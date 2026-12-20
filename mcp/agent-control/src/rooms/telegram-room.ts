import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import type { AuthorizationState, chat, message, Update } from "tdlib-types";
import { z } from "zod";
import { credentialsRoot } from "../core/paths.js";
import { telegramAudio, telegramAuthors, telegramChat, telegramMessage } from "./telegram-content.js";
import { createTelegramClient, TelegramState, type TelegramClient, type TelegramProject, type TelegramSessionStorage } from "./telegram-native.js";
import type { TelegramChatHistory, TelegramSignInStep, TelegramSnapshot, TelegramUnreadSnapshot } from "./telegram-types.js";
import { TelegramUnreadFeed } from "./telegram-unread.js";
import { MAX_ROOM_AUDIO_BYTES, roomAudioData } from "./room-audio.js";

export const TELEGRAM_ROOM_ROUTE = "/api/control/rooms/telegram";
const CHAT_LIMIT = 24;
const CHAT_LISTS = [{ _: "chatListMain" }, { _: "chatListArchive" }] as const;
const CHAT_LOAD_ATTEMPTS = 5;
const REFRESH_MS = 15 * 60 * 1000;
const WAIT_MS = 25_000;

const signInSteps: Partial<Record<AuthorizationState["_"], TelegramSignInStep>> = {
  authorizationStateWaitPhoneNumber: "phone", authorizationStateWaitCode: "code", authorizationStateWaitPassword: "password",
  authorizationStateWaitEmailAddress: "email", authorizationStateWaitEmailCode: "email-code"
};

export class TelegramRoomError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export class TelegramKeychainAccessError extends Error {}

async function readTelegramAudioFile(directory: string, file: string, signal: AbortSignal) {
  const [root, path] = await Promise.all([realpath(directory), realpath(file)]);
  const inside = relative(root, path);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return;
  const uid = process.getuid?.();
  const flags = uid === undefined ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(path, flags);
  try {
    const info = await handle.stat();
    if (!info.isFile() || (uid !== undefined && info.uid !== uid) || !info.size || info.size > MAX_ROOM_AUDIO_BYTES) return;
    const parts: Buffer[] = [];
    for await (const chunk of handle.createReadStream({ start: 0, end: MAX_ROOM_AUDIO_BYTES, autoClose: false, signal })) parts.push(chunk);
    return roomAudioData(Buffer.concat(parts));
  } finally { await handle.close(); }
}

const registrationSchema = z.object({
  apiId: z.string().regex(/^[1-9]\d{0,9}$/).refine(value => Number(value) <= 0x7fffffff),
  apiHash: z.string().regex(/^[a-f0-9]{32}$/i)
}).strict();
type Registration = z.infer<typeof registrationSchema>;

export interface TelegramRegistration {
  read(): Promise<Registration | undefined>;
  authorize?(): Promise<Registration | undefined>;
  write(project: Registration): Promise<void>;
  remove(): Promise<void>;
}

interface TelegramRoomOptions {
  registration?: TelegramRegistration;
  privateRoot?: string;
  state?: TelegramSessionStorage;
  createClient?: typeof createTelegramClient;
}

export class TelegramRoom {
  private project?: TelegramProject;
  private readonly registration?: TelegramRegistration;
  private registrationLoad?: Promise<void>;
  private registrationReadFailed = false;
  private keychainAccessRequired = false;
  private readonly createClient: typeof createTelegramClient;
  private readonly state: TelegramSessionStorage;
  private readonly epoch = randomUUID();
  private revision = 0;
  private readonly waiters = new Set<() => void>();
  private status: TelegramSnapshot["status"];
  private detail?: string;
  private step?: TelegramSignInStep;
  private challenge?: string;
  private client?: TelegramClient;
  private starting?: Promise<void>;
  private resume?: Promise<void>;
  private closing?: Promise<void>;
  private busy = false;
  private syncing = true;
  private account?: string;
  private accountId?: number;
  private session = randomUUID();
  private readonly audio = new Map<string, { chatId: number; messageId: number; fileId: number; expires: number }>();
  private readonly downloadingAudio = new Set<number>();
  private readonly unread = new TelegramUnreadFeed();
  private knownChats = new Set<number>();
  private refreshAt = 0;
  private readonly loadedLists = new Set<string>();
  private readonly failedLists = new Set<string>();
  private loadingChats?: Promise<void>;
  private transition = Promise.resolve();
  private updateTimer?: ReturnType<typeof setTimeout>;

  constructor(options: TelegramRoomOptions = {}) {
    this.registration = (options.state || process.getuid) ? options.registration : undefined;
    this.status = this.registration ? "setup" : "unavailable";
    this.detail = this.registration ? undefined : "Telegram sign-in is unavailable in this build.";
    this.state = options.state ?? new TelegramState(options.privateRoot ?? credentialsRoot());
    this.createClient = options.createClient ?? createTelegramClient;
  }

  close() {
    this.closing ??= Promise.resolve().then(async () => {
      await this.starting;
      await this.client?.close().catch(() => undefined);
      await this.transition;
    });
    clearTimeout(this.updateTimer);
    this.notify();
    return this.closing;
  }

  async route(method: string | undefined, path: string, body: () => Promise<unknown>, search = new URLSearchParams(), signal?: AbortSignal) {
    if (this.closing) throw new TelegramRoomError("The Telegram connection is stopping.", 503);
    if (method === "GET" && path === "") return this.snapshot(search.get("refresh") === "1");
    if (method === "GET" && path === "/events") return this.events(search.get("since"), signal);
    const audio = path.match(/^\/audio\/([a-f0-9]{64})$/)?.[1];
    if (method === "GET" && audio) return this.readAudio(audio, signal);
    if (method === "POST" && path === "/registration") return this.changeRegistration("save", await body());
    if (method === "POST" && path === "/registration/authorize") return this.authorizeRegistration();
    if (method === "DELETE" && path === "/registration") return this.changeRegistration("remove");
    const chat = path.match(/^\/chats\/(-?[1-9]\d{0,15})$/)?.[1];
    if (method === "GET" && chat) return this.history(chat);
    if (method === "POST" && path === "/sign-in") {
      await this.loadRegistration();
      if (this.busy) throw new TelegramRoomError("A Telegram connection request is still in progress.", 409);
      if (!this.project) throw new TelegramRoomError("Configure your Telegram application before signing in.", 409);
      await this.start();
      return { status: this.status };
    }
    if (method === "POST" && path === "/sign-in/answer") return this.answer(await body());
    if (method === "DELETE" && path === "/connection") return this.disconnect();
    throw new TelegramRoomError("Unknown Telegram room operation.", 404);
  }

  private async snapshot(force: boolean): Promise<TelegramSnapshot> {
    await this.loadRegistration(force);
    if (this.project && !this.busy && !this.closing) {
      this.resume ??= this.state.wasConnected().then(async connected => {
        if (connected && !this.busy) await this.start();
      }).catch(() => this.fail());
      await this.resume;
    }
    const revision = this.cursor;
    const client = this.status === "connected" ? this.client : undefined;
    if (client && force) this.unread.invalidate();
    if (client && (force || Date.now() >= this.refreshAt)) this.refreshChats(client);
    const [lists] = client ? await Promise.all([this.readChats(client), this.accountId === undefined && this.readAccount(client)]) : [];
    const unread: TelegramUnreadSnapshot | undefined = client && lists && (lists.available
      ? await this.unread.read(client, this.accountId, this.session, lists.candidates, lists.partial, this.syncing,
        item => this.client === client && this.status === "connected" ? this.rememberAudio(item) : undefined)
      : { status: "unavailable", messages: [] });
    if (client && (this.client !== client || this.status !== "connected")) return this.snapshot(false);
    const chats = lists?.main.flatMap(chat => telegramChat(chat) ?? []) ?? [];
    return { status: this.status, revision, detail: lists?.mainFailed ? "Telegram conversations could not be loaded." : this.detail,
      keychainAccessRequired: this.keychainAccessRequired || undefined, step: this.step, challenge: this.challenge,
      account: this.account, syncing: client ? this.syncing || !!this.loadingChats : undefined, chats, unread };
  }

  private loadRegistration(force = false): Promise<void> | undefined {
    const store = this.registration;
    if (!store) return;
    if (force && this.registrationReadFailed && !this.busy) {
      this.registrationReadFailed = false;
      this.registrationLoad = undefined;
    }
    this.registrationLoad ??= store.read().then(raw => {
      this.useRegistration(raw && registrationSchema.parse(raw));
    }).catch(error => {
      this.registrationReadFailed = true;
      this.keychainAccessRequired = !!store.authorize && error instanceof TelegramKeychainAccessError;
      this.status = "unavailable";
      this.detail = this.keychainAccessRequired ? "Allow Machiya to read its saved Telegram registration in macOS Keychain."
        : "Machiya could not read the saved Telegram registration.";
      this.notify();
    });
    return this.registrationLoad;
  }

  private async authorizeRegistration() {
    if (this.busy) throw new TelegramRoomError("A Telegram connection request is still in progress.", 409);
    if (!this.keychainAccessRequired || !this.registration?.authorize) {
      throw new TelegramRoomError("Telegram does not need Keychain authorization.", 409);
    }
    this.busy = true;
    try {
      await this.registrationLoad;
      if (!this.keychainAccessRequired) return { status: this.status };
      const raw = await this.registration.authorize();
      this.useRegistration(raw && registrationSchema.parse(raw));
      return { status: this.status };
    } catch {
      throw new TelegramRoomError("The Telegram registration is still unavailable. Unlock macOS Keychain and try again.", 503);
    } finally { this.busy = false; }
  }

  private useRegistration(input?: Registration) {
    this.project = input && { apiId: Number(input.apiId), apiHash: input.apiHash };
    this.status = this.project ? "disconnected" : "setup";
    this.keychainAccessRequired = false;
    this.registrationReadFailed = false;
    this.detail = undefined;
    this.resume = undefined;
    this.notify();
  }

  private async changeRegistration(action: "save" | "remove", body?: unknown) {
    const store = this.registration;
    if (!store) throw new TelegramRoomError("A private Telegram credential store is unavailable on this build.", 409);
    const input = action === "save" ? registrationSchema.safeParse(body) : undefined;
    if (input && !input.success) throw new TelegramRoomError("Enter a positive Telegram API ID and a 32-character hexadecimal API hash.", 400);
    if (this.busy || this.closing) throw new TelegramRoomError("A Telegram connection request is still in progress.", 409);

    this.busy = true;
    try {
      await this.loadRegistration();
      if (this.status === "unavailable") {
        const message = this.keychainAccessRequired ? "Authorize access to macOS Keychain and try again."
          : "The private Telegram registration store is unavailable.";
        throw new TelegramRoomError(message, 503);
      }
      await this.resume;
      if (this.client || this.starting || (this.project && await this.state.wasConnected())) {
        throw new TelegramRoomError("Disconnect the Telegram account before removing its registration.", 409);
      }
      if (input?.success) {
        if (this.project) throw new TelegramRoomError("Remove the existing registration before saving a new one.", 409);
        await store.write(input.data);
        this.useRegistration(input.data);
      } else {
        await store.remove();
        this.useRegistration();
      }
      return { status: this.status };
    } catch (error) {
      if (error instanceof TelegramRoomError) throw error;
      throw new TelegramRoomError("Machiya could not update the saved Telegram registration.", 503);
    } finally { this.busy = false; }
  }

  private async readAccount(client: TelegramClient) {
    const user = await client.invoke({ _: "getMe" }).catch(() => undefined);
    if (this.client !== client) return;
    if (user) this.account = [user.first_name, user.last_name].filter(Boolean).join(" ") || "Telegram account";
    let id = user?.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      const option = await client.invoke({ _: "getOption", name: "my_id" }).catch(() => undefined);
      if (option?._ === "optionValueInteger") id = Number(option.value);
    }
    if (this.client === client && typeof id === "number" && Number.isSafeInteger(id) && id > 0) this.accountId = id;
  }

  private rememberAudio(item: message) {
    const clip = telegramAudio(item);
    if (!clip || !Number.isSafeInteger(item.chat_id) || !Number.isSafeInteger(item.id)) return;
    const id = createHash("sha256").update(`${this.session}/${item.chat_id}/${item.id}/${clip.file.id}`).digest("hex");
    this.audio.delete(id);
    this.audio.set(id, { chatId: item.chat_id, messageId: item.id, fileId: clip.file.id, expires: Date.now() + 2 * REFRESH_MS });
    if (this.audio.size > 512) this.audio.delete(this.audio.keys().next().value!);
    return { id, name: clip.name, ...(clip.duration > 0 ? { duration: clip.duration } : {}) };
  }

  private async readAudio(id: string, signal?: AbortSignal) {
    const entry = this.audio.get(id);
    const client = this.client;
    if (!entry || entry.expires <= Date.now() || !client || this.status !== "connected") {
      throw new TelegramRoomError("This Telegram audio is no longer in the loaded messages. Refresh Telegram and try again.", 404);
    }
    if (this.downloadingAudio.size >= 4 || this.downloadingAudio.has(entry.fileId)) {
      throw new TelegramRoomError("Telegram audio is busy. Try again in a moment.", 429);
    }
    const deadline = AbortSignal.any([AbortSignal.timeout(25_000), ...(signal ? [signal] : [])]);
    deadline.throwIfAborted();
    this.downloadingAudio.add(entry.fileId);
    let onAbort!: () => void;
    const canceled = new Promise<never>((_, reject) => {
      onAbort = () => {
        void client.invoke({ _: "cancelDownloadFile", file_id: entry.fileId, only_if_pending: false }).catch(() => undefined);
        reject(new TelegramRoomError("The Telegram audio download timed out or was canceled.", 408));
      };
      deadline.addEventListener("abort", onAbort, { once: true });
    });
    const loading = this.downloadAudio(client, entry, deadline).finally(() => this.downloadingAudio.delete(entry.fileId));
    try { return await Promise.race([canceled, loading]); }
    finally { deadline.removeEventListener("abort", onAbort); }
  }

  private async downloadAudio(client: TelegramClient, { chatId, messageId, fileId }: { chatId: number; messageId: number; fileId: number },
    signal: AbortSignal) {
    const check = async () => {
      const [chat, item] = await Promise.all([
        client.invoke({ _: "getChat", chat_id: chatId }).catch(() => undefined),
        client.invoke({ _: "getMessage", chat_id: chatId, message_id: messageId }).catch(() => undefined)
      ]);
      if (this.client !== client || this.status !== "connected" || chat?.id !== chatId || chat.has_protected_content || chat.type._ === "chatTypeSecret"
        || item?.id !== messageId || item.chat_id !== chatId || telegramAudio(item)?.file.id !== fileId) {
        throw new TelegramRoomError("This Telegram message no longer allows an audio preview.", 404);
      }
      signal.throwIfAborted();
    };
    await check();
    const downloaded = await client.invoke({ _: "downloadFile", file_id: fileId, priority: 16,
      offset: 0, limit: MAX_ROOM_AUDIO_BYTES + 1, synchronous: true }).catch(() => undefined);
    if (!downloaded || downloaded.id !== fileId || !downloaded.local.is_downloading_completed || !downloaded.local.path) {
      throw new TelegramRoomError("Telegram could not download this audio within the 8 MiB limit.", 422);
    }
    await check();
    const data = await readTelegramAudioFile(this.state.directory, downloaded.local.path, signal);
    if (!data) throw new TelegramRoomError("This Telegram audio has an unsupported format or exceeds 8 MiB.", 422);
    return data;
  }

  private refreshChats(client: TelegramClient) {
    if (this.loadingChats) return;
    this.refreshAt = Date.now() + REFRESH_MS;
    const lists = CHAT_LISTS.filter(list => !this.loadedLists.has(list._));
    if (!lists.length) return;
    const loading = Promise.all(lists.map(chat_list => this.loadChatList(client, chat_list))).then(() => undefined).finally(() => {
      if (this.loadingChats === loading) this.loadingChats = undefined;
      if (this.client === client) this.notifySoon();
    });
    this.loadingChats = loading;
  }

  private async loadChatList(client: TelegramClient, chat_list: typeof CHAT_LISTS[number]) {
    this.failedLists.delete(chat_list._);
    try {
      for (let attempt = 0; attempt < CHAT_LOAD_ATTEMPTS && this.client === client; attempt++) {
        const current = await client.invoke({ _: "getChats", chat_list, limit: CHAT_LIMIT });
        if (current.chat_ids.length >= CHAT_LIMIT || (current.total_count > 0 && current.chat_ids.length >= current.total_count)) return;
        await client.invoke({ _: "loadChats", chat_list, limit: CHAT_LIMIT - current.chat_ids.length });
      }
    } catch (error) {
      // TDLib uses 404 to indicate an exhausted chat list.
      if (this.client !== client) return;
      if ((error as { code?: number } | null)?.code === 404) this.loadedLists.add(chat_list._);
      else this.failedLists.add(chat_list._);
    }
  }

  private async readChats(client: TelegramClient) {
    const limit = CHAT_LIMIT + 1;
    const lists = await Promise.all(CHAT_LISTS.map(chat_list => client.invoke({ _: "getChats", chat_list, limit }).catch(() => undefined)));
    const [mainList] = lists;
    const ids = new Set(lists.flatMap(list => list?.chat_ids.slice(0, CHAT_LIMIT) ?? []));
    const chats = new Map<number, chat>();
    await Promise.all([...ids].map(async chat_id => {
      const chat = await client.invoke({ _: "getChat", chat_id }).catch(() => undefined);
      if (chat?.id === chat_id) chats.set(chat_id, chat);
    }));
    const main = mainList?.chat_ids.slice(0, CHAT_LIMIT).flatMap(id => chats.get(id) ?? []) ?? [];
    if (client === this.client) this.knownChats = new Set(main.filter(chat => chat.type._ !== "chatTypeSecret").map(chat => chat.id));
    const partial = this.loadingChats !== undefined || this.failedLists.size > 0 || chats.size < ids.size || lists.some(list => !list ||
      list.total_count > list.chat_ids.length || list.chat_ids.length > CHAT_LIMIT);
    return { main, mainFailed: !mainList, available: lists.some(Boolean), candidates: [...chats.values()], partial };
  }

  private async history(chatId: string): Promise<TelegramChatHistory> {
    const client = this.client;
    const id = Number(chatId);
    if (!client || this.status !== "connected" || !Number.isSafeInteger(id) || !this.knownChats.has(id)) {
      throw new TelegramRoomError("Choose a conversation from this Telegram account.", 404);
    }
    // Recheck the provider before reading history, including changes while the room was open.
    const chat = await client.invoke({ _: "getChat", chat_id: id }).catch(() => undefined);
    if (!chat || chat.type._ === "chatTypeSecret" || chat.has_protected_content) {
      throw new TelegramRoomError("This Telegram conversation cannot be previewed.", 409);
    }
    const history = await client.invoke({ _: "getChatHistory", chat_id: id, limit: 30, only_local: this.syncing }).catch(() => undefined);
    if (!history || this.client !== client || this.status !== "connected") throw new TelegramRoomError("Telegram messages could not be loaded.", 503);
    const messages = history.messages.flatMap(item => item ? [item] : []);
    const authors = await telegramAuthors(client, messages);
    if (this.client !== client || this.status !== "connected") throw new TelegramRoomError("Telegram messages could not be loaded.", 503);
    return { chatId, messages: messages.flatMap(item => {
      const message = telegramMessage(item, this.accountId, media => this.rememberAudio(media));
      if (!message) return [];
      if (!message.author && item.sender_id._ === "messageSenderUser") message.author = authors.get(item.sender_id.user_id);
      return [message];
    }) };
  }

  private start() {
    if (this.starting) return this.starting;
    if (this.client || !this.project || this.closing) return;
    this.detail = undefined;
    this.status = "connecting";
    this.syncing = true;
    this.notify();
    this.starting = this.createClient(this.project, this.state).then(async client => {
      if (this.closing) { await client.close().catch(() => undefined); return; }
      this.client = client;
      this.session = randomUUID();
      this.audio.clear();
      client.on("update", update => { if (this.client === client && !this.closing) this.update(update); });
      client.on("error", () => {
        if (this.client === client && this.status === "connecting") this.fail();
      });
      client.on("close", () => {
        if (this.client !== client) return;
        this.client = undefined;
        this.account = undefined;
        this.accountId = undefined;
        this.unread.invalidate();
        this.knownChats.clear();
        this.audio.clear();
        this.loadingChats = undefined;
        this.loadedLists.clear();
        this.failedLists.clear();
        this.step = this.challenge = undefined;
        this.status = "disconnected";
        this.notify();
      });
    }).catch(() => this.fail()).finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private update(update: Update) {
    switch (update._) {
      case "updateAuthorizationState": this.authorization(update.authorization_state); break;
      case "updateConnectionState": {
        const syncing = update.state._ !== "connectionStateReady";
        if (syncing === this.syncing) break;
        this.syncing = syncing;
        if (!syncing) {
          this.refreshAt = 0;
          this.unread.invalidate();
        }
        this.notify();
        break;
      }
      case "updateChatReadInbox": case "updateChatLastMessage": case "updateMessageContent": case "updateDeleteMessages":
      case "updateChatHasProtectedContent":
        this.unread.invalidate(update.chat_id);
        this.notifySoon();
        break;
      case "updateNewMessage":
        this.unread.invalidate(update.message.chat_id);
        this.notifySoon();
        break;
      case "updateNewChat": case "updateChatTitle": case "updateChatPosition": case "updateChatAddedToList":
      case "updateChatRemovedFromList": this.notifySoon();
    }
  }

  private authorization(state: AuthorizationState) {
    const step = signInSteps[state._];
    this.step = step;
    this.challenge = step ? randomUUID() : undefined;
    if (step) {
      this.status = "sign-in";
      this.detail = undefined;
    } else if (state._ === "authorizationStateReady") {
      this.status = "connected";
      this.detail = undefined;
      this.refreshAt = 0;
      this.persist(() => this.state.connected());
    } else if (state._ === "authorizationStateLoggingOut" || state._ === "authorizationStateClosing") {
      this.status = "connecting";
      this.account = undefined;
      this.accountId = undefined;
      this.unread.invalidate();
      this.knownChats.clear();
      this.audio.clear();
    } else if (state._ !== "authorizationStateWaitTdlibParameters" && state._ !== "authorizationStateClosed") {
      this.status = "error";
      this.detail = "This Telegram account requires a sign-in method this build does not support.";
    }
    if (state._ === "authorizationStateLoggingOut" || state._ === "authorizationStateWaitPhoneNumber") this.persist(() => this.state.disconnected());
    this.notify();
  }

  private persist(action: () => Promise<void>) {
    this.transition = this.transition.then(action).catch(() => {
      this.detail = "The private Telegram session could not be saved.";
      this.notify();
    });
  }

  private fail() {
    this.status = "error";
    this.detail = "Telegram could not open its private local client.";
    this.notify();
  }

  private async answer(body: unknown) {
    const input = body as { challenge?: unknown; value?: unknown } | null;
    if (!this.client || this.status !== "sign-in" || this.busy || !input || input.challenge !== this.challenge) {
      throw new TelegramRoomError("The Telegram sign-in step changed. Check the current prompt.", 409);
    }
    const value = typeof input.value === "string" && input.value.length <= 512 ? input.value : "";
    if (!value) throw new TelegramRoomError("Enter the requested Telegram sign-in value.", 400);
    this.busy = true;
    try {
      switch (this.step) {
        case "phone": await this.client.invoke({ _: "setAuthenticationPhoneNumber", phone_number: value.trim() }); break;
        case "email": await this.client.invoke({ _: "setAuthenticationEmailAddress", email_address: value.trim() }); break;
        case "code": await this.client.invoke({ _: "checkAuthenticationCode", code: value.trim() }); break;
        case "email-code": await this.client.invoke({ _: "checkAuthenticationEmailCode", code: { _: "emailAddressAuthenticationCode", code: value.trim() } }); break;
        case "password": await this.client.invoke({ _: "checkAuthenticationPassword", password: value }); break;
      }
      if (this.challenge === input.challenge) {
        this.challenge = undefined;
        this.status = "connecting";
        this.notify();
      }
    } catch (error) {
      const limited = (error as { code?: number } | null)?.code === 429;
      throw new TelegramRoomError(limited ? "Telegram limited sign-in attempts. Try again later." : "Telegram did not accept this sign-in entry. Check it and try again.", limited ? 429 : 400);
    } finally { this.busy = false; }
    return { status: this.status };
  }

  private async disconnect() {
    if (this.busy) throw new TelegramRoomError("A Telegram connection request is still in progress.", 409);
    this.busy = true;
    try {
      await this.starting;
      if (this.status === "connected") await this.client?.invoke({ _: "logOut" });
      else await this.client?.close();
      await this.transition;
      await this.state.disconnected();
      if (!this.client && this.project) {
        this.status = "disconnected";
        this.detail = undefined;
        this.notify();
      }
      return { disconnected: true };
    } catch { throw new TelegramRoomError("Telegram could not close this connection.", 503); }
    finally { this.busy = false; }
  }

  private get cursor() { return `${this.epoch}:${this.revision}`; }

  private notify() {
    this.revision++;
    for (const resolve of this.waiters) resolve();
  }

  private notifySoon() {
    if (this.updateTimer) return;
    this.updateTimer = setTimeout(() => { this.updateTimer = undefined; this.notify(); }, 200);
    this.updateTimer.unref();
  }

  private async events(since: string | null, signal?: AbortSignal) {
    if (since === this.cursor && !signal?.aborted) {
      if (this.waiters.size >= 8) throw new TelegramRoomError("Too many Telegram listeners.", 429);
      await new Promise<void>(resolve => {
        const complete = () => { clearTimeout(timer); this.waiters.delete(complete); signal?.removeEventListener("abort", complete); resolve(); };
        const timer = setTimeout(complete, WAIT_MS);
        timer.unref();
        this.waiters.add(complete);
        signal?.addEventListener("abort", complete, { once: true });
      });
    }
    return { revision: this.cursor };
  }
}
