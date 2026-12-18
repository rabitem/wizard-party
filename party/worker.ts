import { routePartykitRequest, Server, type Connection, type ConnectionContext, type WSMessage } from 'partyserver';
import { ClientCommandType, GameEventType } from '../shared/domain';
import type { SocketSession } from './room/ports';
import { GameRoom } from './room/game-room';
import {
  CLIENT_VERSION_QUERY_PARAM,
  DurableObjectOutbox,
  HttpTelemetryTransport,
  extractClientInfo,
  NOOP_TELEMETRY,
  TelemetryRecorder,
  type GameTelemetry,
} from './telemetry';
import { AlarmMultiplexer } from './utils/alarm-multiplexer';
import { createTournamentMatchServices, type MatchResultOutbox, type TournamentMatchServices } from './tournament';
import { createCharacterTicketVerifier } from './session/character-tickets';

interface Env {
  Main: DurableObjectNamespace<Main>;
  /** The app's /api/telemetry/ingest; telemetry is disabled when unset. */
  TELEMETRY_INGEST_URL?: string;
  TELEMETRY_INGEST_SECRET?: string;
  /** Shared with the Next.js server (tickets, result signatures); tournaments are unavailable when unset. */
  TOURNAMENT_SECRET?: string;
  /** The app's /api/tournaments/match-results; tournaments are unavailable when unset. */
  TOURNAMENT_RESULT_URL?: string;
  /** Shared with the Next.js server (character tickets); seats show no looks when unset. */
  CHARACTER_TICKET_SECRET?: string;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}

const ALARM_CHANNELS = {
  GAME: 'game',
  TELEMETRY: 'telemetry',
  TOURNAMENT: 'tournament',
  TOURNAMENT_RESULTS: 'tournament-results',
} as const;
/** RFC 6455 close code for a data type the endpoint cannot accept. */
const UNSUPPORTED_DATA_CLOSE_CODE = 1003;
const AUDIO_SOCKET_CHECK_MS = 60_000;
const MAX_VERSION_LENGTH = 64;

/** Cloudflare transport and storage adapter for the game server. */
export class Main extends Server<Env> {
  static options = { hibernate: true };
  private readonly closing = new Set<WebSocket>();
  private audioTimer?: ReturnType<typeof setInterval>;
  private gameServer!: GameRoom;
  private outbox: DurableObjectOutbox | null = null;
  private resultOutbox: MatchResultOutbox | null = null;
  private alarms!: AlarmMultiplexer;

  async onStart(): Promise<void> {
    const storage = this.ctx.storage;
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(
      JSON.stringify({ type: ClientCommandType.PING }),
      JSON.stringify({ type: GameEventType.PONG }),
    ));
    this.alarms = new AlarmMultiplexer(storage);
    const gameAlarm = this.alarms.channel(ALARM_CHANNELS.GAME);

    this.gameServer = new GameRoom(
      {
        id: this.name,
        storage: {
          get: (key) => storage.get(key),
          put: (key, value) => storage.put(key, value),
          setAlarm: (time) => gameAlarm.setAlarm(time),
          deleteAlarm: () => gameAlarm.deleteAlarm(),
        },
        broadcast: (message, without) => this.broadcast(message, without),
        getConnections: () => this.roomSockets(),
        retainAudio: needed => this.retainAudio(needed),
      },
      undefined,
      this.createTelemetry(),
      { tournament: this.createTournamentServices(), characterTickets: createCharacterTicketVerifier(this.env.CHARACTER_TICKET_SECRET) }
    );
    await this.gameServer.onStart();
    await this.resultOutbox?.resume();
  }

  // A close can itself wake the room. PartyServer lists only OPEN sockets, so include
  // the closing socket through startup to run the usual disconnect debounce exactly once.
  async webSocketClose(ws: WebSocket, code: number, reason: string, clean: boolean): Promise<void> {
    this.closing.add(ws);
    try {
      await super.webSocketClose(ws, code, reason, clean);
    } finally {
      this.closing.delete(ws);
    }
  }

  private *roomSockets(): Iterable<Connection<SocketSession>> {
    yield* this.getConnections<SocketSession>();
    // super.webSocketClose wraps the socket with the PartyServer attachment before onStart.
    for (const ws of this.closing) {
      if (ws.readyState !== WebSocket.OPEN) yield ws as Connection<SocketSession>;
    }
  }

  /** A pending timer prevents eviction of volatile uploads until their owners leave. */
  private retainAudio(needed: boolean): void {
    if (!needed) {
      if (this.audioTimer !== undefined) clearInterval(this.audioTimer);
      this.audioTimer = undefined;
    } else {
      this.audioTimer ??= setInterval(() => this.retainAudio(this.ctx.getWebSockets().length > 0), AUDIO_SOCKET_CHECK_MS);
    }
  }

  private createTournamentServices(): TournamentMatchServices {
    const { services, outbox } = createTournamentMatchServices({
      secret: this.env.TOURNAMENT_SECRET,
      resultUrl: this.env.TOURNAMENT_RESULT_URL,
      storage: this.ctx.storage,
      matchAlarm: this.alarms.channel(ALARM_CHANNELS.TOURNAMENT),
      resultsAlarm: this.alarms.channel(ALARM_CHANNELS.TOURNAMENT_RESULTS),
    });
    this.resultOutbox = outbox;
    return services;
  }

  private createTelemetry(): GameTelemetry {
    const { TELEMETRY_INGEST_URL: url, TELEMETRY_INGEST_SECRET: secret, CF_VERSION_METADATA: version } = this.env;
    if (!url || !secret) return NOOP_TELEMETRY;

    this.outbox = new DurableObjectOutbox({
      storage: this.ctx.storage,
      transport: new HttpTelemetryTransport({ url, secret, producer: 'wizard-party-worker' }),
      alarm: this.alarms.channel(ALARM_CHANNELS.TELEMETRY),
    });
    return new TelemetryRecorder({
      roomId: this.name,
      serverVersion: version?.id ?? null,
      sink: this.outbox,
    });
  }

  onConnect(connection: Connection<SocketSession>, ctx: ConnectionContext): void {
    this.gameServer.onConnect(connection, extractClientInfo(ctx.request));
  }

  onMessage(connection: Connection<SocketSession>, message: WSMessage): void {
    if (typeof message !== 'string') {
      this.gameServer.onInvalidFrame(connection);
      connection.close(UNSUPPORTED_DATA_CLOSE_CODE, 'Text messages required');
      return;
    }
    this.gameServer.onMessage(message, connection);
  }

  onClose(connection: Connection<SocketSession>, code: number, reason: string, wasClean: boolean): void {
    this.gameServer.onClose(connection, { code, reason, wasClean });
  }

  async onAlarm(): Promise<void> {
    await this.alarms.dispatch({
      [ALARM_CHANNELS.GAME]: () => this.gameServer.onAlarm(),
      [ALARM_CHANNELS.TELEMETRY]: () => this.outbox?.flush(),
      [ALARM_CHANNELS.TOURNAMENT]: () => this.gameServer.onTournamentAlarm(),
      [ALARM_CHANNELS.TOURNAMENT_RESULTS]: () => this.resultOutbox?.flush(),
    });
  }

  async onRequest(request: Request): Promise<Response> {
    return this.gameServer.onRequest(request);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return Response.json({ status: 'ok', service: 'wizard-party', platform: 'cloudflare-workers' });
    }
    // Preserve room availability URLs used by previously deployed clients.
    if (url.pathname.startsWith('/party/')) {
      url.pathname = url.pathname.replace('/party/', '/parties/main/');
    }
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      // PartyServer stores the URL in the bounded attachment. Let it mint a unique socket id
      // rather than accepting a duplicate _pk from a tab that is still connected.
      const version = url.searchParams.get(CLIENT_VERSION_QUERY_PARAM);
      url.search = '';
      if (version && version.length <= MAX_VERSION_LENGTH) url.searchParams.set(CLIENT_VERSION_QUERY_PARAM, version);
    }
    if (url.href !== request.url) request = new Request(url, request);
    return (await routePartykitRequest(request, env)) ?? new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
