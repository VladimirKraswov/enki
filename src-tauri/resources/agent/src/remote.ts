// LAN remote-control client. This is a transport adapter over the existing
// Runtime, not another agent loop: Hub stores snapshots/commands, this Runtime
// executes them through its dispatcher, queue and interaction broker.
import {probeProviderUsage} from './models/probe-usage.ts';
import type { Runtime } from "./core/runtime.ts";
import { validSettings, type RuntimeSettings } from "./core/settings.ts";
import { findModel, refreshCatalog } from "./sdk/adapter.ts";
import {workerAction} from './extensions/workers.ts';
import { sessionDTO, type SessionRecord } from "./sessions/catalog.ts";
import path from "node:path";
import { validDirectory } from "./platform/paths.ts";
import { isModelRef, isReadOnlyOrigin, type CommandRequest, type ModelRef, type PromptPart } from "./protocol.ts";
import { remoteOverview, remoteDetail, readRemoteImage } from "./remote/snapshot.ts";
import { RemoteSyncTransport, type RemoteCommand } from "./remote/sync.ts";
import { hubRequest } from "./remote/hub.ts";
import { handoffModel, remoteTransferModel, transferModelPolicy } from "./remote/transfer-model.ts";
import { newRemoteProject } from "./remote/project.ts";
import { remoteQueueCommand } from './remote/queue.ts';
import fs from "node:fs";
import {randomUUID} from 'node:crypto';
import {targetMode,moveRemoteSession} from './remote/projects.ts';
import {remoteScheduleCommand} from './remote/schedules.ts';
export { fitRemoteDetail } from "./remote/snapshot.ts";

function text(value: unknown, limit = 200_000): string {
  if (typeof value !== "string") throw new Error("Нужен текст.");
  if (value.length > limit) throw new Error("Текст слишком длинный.");
  return value;
}

export class RemoteControl {
  private updates: unknown = null;
  private readonly transport: RemoteSyncTransport;

  constructor(private readonly runtime: Runtime, intervalMs = 1_000) {
    this.transport = new RemoteSyncTransport(runtime, intervalMs, {
      request: hubRequest(runtime), overview: () => this.overview(),
      detail: session => this.detail(session), execute: (command, signal) => this.execute(command, signal),
    });
  }
  start(): void { this.transport.start(); }
  stop(): void { this.transport.stop(); }

  overview(): Record<string, unknown> { return remoteOverview(this.runtime, this.updates); }
  detail(sessionID: string): Record<string, unknown> { return remoteDetail(this.runtime, sessionID); }

  private record(command: RemoteCommand): SessionRecord {
    if (!command.session) throw new Error("Не указана сессия.");
    const record = this.runtime.catalog.get(command.session);
    if (!record) throw new Error("Сессия не найдена.");
    return record;
  }

  private submit(command: RemoteCommand, kind: CommandRequest["kind"], payload: CommandRequest["payload"]): unknown {
    if (!command.session) throw new Error("Не указана сессия.");
    const record = this.record(command);
    const request = { id: command.id, sessionID: record.id, directory: record.directory, kind, payload } as CommandRequest;
    return this.runtime.dispatcher.submit(request,
      kind === "prompt" || kind === "steer" ? { source: "manual", sourceId: null } : undefined);
  }

  /** Browser-prepared images/text only: bounded data URLs, never local paths. */
  private promptAttachments(value: unknown): PromptPart[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > 6) throw new Error("Можно прикрепить не больше 6 файлов.");
    return value.map((item): PromptPart => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Некорректное вложение.");
      const part = item as Record<string, unknown>;
      const mime = part.mime, url = part.url;
      const filename = typeof part.filename === "string"
        ? part.filename.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) || "файл" : "файл";
      if (mime === "text/plain") {
        if (typeof url !== "string" || url.length > 1_600_000 || !/^data:text\/plain(?:;charset=[^;,]+)?;base64,[A-Za-z0-9+/]*={0,2}$/.test(url))
          throw new Error(`Текстовое вложение «${filename}» не подготовлено.`);
      } else if (typeof mime === "string" && /^(image\/(png|jpeg|webp|gif))$/.test(mime)) {
        if (typeof url !== "string" || url.length > 2_400_000 || !new RegExp("^data:" + mime + ";base64,[A-Za-z0-9+/]*={0,2}$").test(url))
          throw new Error(`Изображение «${filename}» не подготовлено.`);
      } else throw new Error(`В удалённом режиме поддерживаются изображения и текстовые файлы; «${filename}» не отправлен.`);
      return { type: "file", mime, filename, url };
    });
  }

  private verifyTransferModel(model: ModelRef): void {
    if (!findModel(this.runtime.modelRuntime, model.providerID, model.modelID))
      throw new Error(model.providerID === remoteTransferModel.providerID && model.modelID === remoteTransferModel.modelID
        ? "На получателе недоступна локальная Muse Glimmer 1.5. Другая модель не выбрана."
        : "Модель выбранного чата недоступна на получателе. Другая модель не выбрана.");
  }

  private async execute(command: RemoteCommand, signal: AbortSignal): Promise<unknown> {
    const payload = command.payload;
    switch (command.kind) {
      case 'schedule.read': case 'schedule.update': case 'schedule.remove': case 'schedule.toggle':
        return remoteScheduleCommand(this.runtime,command);
      case 'image.read': return readRemoteImage(this.runtime,this.record(command).id,payload);
      case "prompt": {
        const record = this.record(command);
        if (isReadOnlyOrigin(record.origin)) throw new Error("Архив доступен только для чтения.");
        const rawModel = payload.model;
        if (rawModel !== undefined && rawModel !== null && !isModelRef(rawModel)) throw new Error("Некорректная модель.");
        const model = payload.modelPolicy === transferModelPolicy || !isModelRef(rawModel) ? handoffModel(record.model) : rawModel;
        if (payload.modelPolicy === transferModelPolicy || !isModelRef(rawModel)) this.verifyTransferModel(model);
        const attachments = this.promptAttachments(payload.attachments);
        const promptParts = (value: string): PromptPart[] => [
          ...(value.trim() ? [{ type: "text" as const, text: value }] : []), ...attachments,
        ];
        // Distinct fields: older receivers reject missing text, never run a
        // correction as a standalone prompt after a downgrade or stale view.
        if (payload.steerText !== undefined || payload.queueText !== undefined) {
          if (payload.text !== undefined || (payload.steerText !== undefined && payload.queueText !== undefined)) throw Error('Выберите один способ отправки.');
          const value = text(payload.steerText ?? payload.queueText);
          if ((!value.trim() && !attachments.length) || !this.runtime.dispatcher.inFlight(record.id)) throw Error('Нет активного задания. Проверьте чат.');
          const preview = this.runtime.registry.live(record.id)?.remotePreview();
          if (!preview || preview.turn !== payload.turn) throw Error('Текущее задание изменилось. Проверьте чат.');
          if (payload.steerText !== undefined) {
            if (!preview.canSteer) throw Error('Уточнение сейчас недоступно.');
            return { receipt: this.submit(command, 'steer', {parts:promptParts(value),model:record.model ?? model}) };
          }
          return { queued:true, queue:this.runtime.queue.enqueue(record.id,record.directory,{id:command.id,text:value.trim() || 'Проанализируй приложенные файлы.',parts:attachments,model}) };
        }
        const value = text(payload.text);
        if (!value.trim() && !attachments.length) throw new Error("Пустой запрос.");
        if (this.runtime.dispatcher.inFlight(record.id)) {
          return { queued: true, queue: this.runtime.queue.enqueue(record.id, record.directory, { id: command.id, text: value.trim() || 'Проанализируй приложенные файлы.', parts: attachments, model }) };
        }
        return { receipt: this.submit(command, "prompt", { parts: promptParts(value), model }) };
      }
      case "paste": {
        // Deliver text into the receiving chat without starting the agent: the
        // Hub stores this payload, the desktop shell appends it to the composer
        // draft and the request stays unsent until the person decides.
        const record = this.record(command);
        if (isReadOnlyOrigin(record.origin)) throw new Error("Архив доступен только для чтения.");
        const value = text(payload.text, 32_000);
        if (!value.trim()) throw new Error("Пустой текст.");
        return { staged: true, session: record.id, text: value };
      }
      case 'worker.cancel':case 'worker.result': {
        const parent=this.record(command);
        if(typeof payload.key!=='string')throw Error('Нет ключа воркера.');
        return workerAction(this.runtime,parent.id,payload.key,command.kind==='worker.cancel'?'cancel':'result');
      }
      case "stop": {
        const record = this.record(command);
        this.runtime.queue.stop(record.id);
        await this.runtime.dispatcher.abort(record.id);
        return { stopped: true };
      }
      case "model.set": {
        if (!isModelRef(payload.model)) throw new Error("Некорректная модель.");
        return { receipt: this.submit(command, "model.set", { model: payload.model }) };
      }
      case "compact": return { receipt: this.submit(command, "compact", {}) };
      case 'provider.usage': {
        this.record(command);
        const ref = payload.model;
        if (!isModelRef(ref) || !['kz-codex','hub-grok','kimi-coding','deepseek'].includes(ref.providerID)) throw Error('Нет квоты провайдера.');
        try { return await probeProviderUsage(this.runtime.modelRuntime,ref.providerID,ref.modelID,AbortSignal.any([signal,AbortSignal.timeout(10000)])); }
        catch { throw Error('Провайдер не вернул данные.'); }
      }
      case 'question.reply.files':
      case 'question.reply': {
        const record=this.record(command);
        const question=this.runtime.interactions.pendingQuestions(record.directory).find(q=>q.id===payload.id && q.sessionID===record.id);
        if (!question || !runtimeId(payload.id)) throw Error('Вопрос уже закрыт или относится к другому чату.');
        const files=this.promptAttachments(payload.attachments);
        if ((command.kind==='question.reply.files') !== !!files.length) throw Error('Проверьте вложения ответа.');
        const parts:PromptPart[]=[];
        const indexes=payload.fields;
        files.forEach((file,i)=>{
          const index=Array.isArray(indexes)?indexes[i]:null;
          if(!Number.isInteger(index)||index<0||index>=question.questions.length||question.questions[index].custom===false)throw Error('Не указан вопрос для вложения.');
          parts.push({type:'text',text:`Вложение к вопросу №${index+1}:`},file);
        });
        if (!this.runtime.interactions.replyQuestion(payload.id, payload.answers, record.directory, parts)) throw new Error('Вопрос уже закрыт.');
        return { answered: true };
      }
      case "question.reject":
        if (!runtimeId(payload.id) || !this.runtime.interactions.rejectQuestion(payload.id)) throw new Error("Вопрос уже закрыт.");
        return { rejected: true };
      case "permission.reply": {
        if (!runtimeId(payload.id) || !["once", "always", "reject"].includes(String(payload.reply))) throw new Error("Некорректный ответ.");
        if (!this.runtime.interactions.replyPermission(payload.id, payload.reply as "once" | "always" | "reject")) throw new Error("Запрос уже закрыт.");
        return { answered: true };
      }
      case 'session.move': return {session:sessionDTO(await moveRemoteSession(this.runtime,this.record(command).id,payload))};
      case "session.create": {
        if (command.session !== null && command.session !== undefined) throw new Error("Новая сессия не может ссылаться на существующий чат.");
        const mode=targetMode(payload),project=mode==='new';
        const rawModel = payload.model;
        if (rawModel !== undefined && rawModel !== null && !isModelRef(rawModel)) throw new Error("Некорректная модель.");
        const useLocal = payload.modelPolicy === transferModelPolicy || !isModelRef(rawModel);
        const model = useLocal ? remoteTransferModel : rawModel;
        if (useLocal) this.verifyTransferModel(model);
        const prompt = payload.prompt === undefined ? "" : text(payload.prompt);
        const attachments = this.promptAttachments(payload.attachments);
        signal.throwIfAborted();
        const directory = project ? newRemoteProject(payload.projectName) : mode==='outside' ? this.runtime.prepareChatWorkspace(randomUUID()).directory : text(payload.directory, 4096);
        if (!path.isAbsolute(directory) || !validDirectory(directory)) throw new Error("Папка проекта недоступна на этом компьютере.");
        let created: SessionRecord;
        try { created = this.runtime.registry.create({ directory, model, permission: [{ permission: "*", pattern: "*", action: "allow" }] }); }
        catch (error) {
          if (project) { try { fs.rmdirSync(directory); } catch { /* Never delete files or a nonempty directory. */ } }
          throw error;
        }
        let receipt: unknown = null;
        if (prompt.trim() || attachments.length) {
          receipt = this.runtime.dispatcher.submit({ id: `${command.id}:prompt`, sessionID: created.id, directory,
            kind: "prompt", payload: { parts: [{ type: "text", text: prompt.trim() ? prompt : 'Проанализируй приложенные файлы.' }, ...attachments], model } }, { source: "manual", sourceId: null });
        }
        return { session: sessionDTO(created), receipt, ...(project ? { project: { directory, name: path.basename(directory) } } : {}) };
      }
      case "settings.update": {
        const patch = payload.patch;
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Некорректные настройки.");
        const p = patch as Record<string, unknown>;
        const allowed = new Set(["defaultPolicy", "browserEnabled", "lspEnabled", "compaction"]);
        if (Object.keys(p).some(key => !allowed.has(key))) throw new Error("Эта настройка пока не доступна удалённо.");
        const next = { ...this.runtime.settings(), ...p } as RuntimeSettings;
        if (!validSettings(next)) throw new Error("Некорректные настройки.");
        const {harnessProfiles:_private,...settings}=this.runtime.saveSettings(next);
        return {settings};
      }
      case 'queue.edit.files': case 'queue.steer.files': {
        const files=this.promptAttachments(payload.attachments);
        if(!files.length || payload.editing!==true)throw Error('Нет подготовленных вложений.');
        return remoteQueueCommand(this.runtime,{...command,kind:command.kind.slice(0,-6)},files);
      }
      case 'queue.remove': case 'queue.hold': case 'queue.edit': case 'queue.release': case 'queue.steer':
        return remoteQueueCommand(this.runtime,command);
      case "queue.pause": {
        const record = this.record(command); this.runtime.queue.pause(record.id, null); return this.runtime.queue.state(record.id);
      }
      case "queue.resume": {
        const record = this.record(command);
        return this.runtime.queue.resume(record.id, isModelRef(payload.model) ? payload.model as ModelRef : undefined);
      }
      case "update.check": case "update.prepare": case "update.apply": {
        const action = command.kind.slice("update.".length);
        const result = await this.runtime.config.broker.call("updates.control", { action }, signal, 120_000);
        this.updates = result;
        return { update: result };
      }
      case "providers.refresh": {
        const errors = await refreshCatalog(this.runtime.modelRuntime, AbortSignal.timeout(30_000));
        this.runtime.modelAccess?.invalidate(); void this.runtime.modelAccess?.refresh();
        return { errors };
      }
      default: throw new Error("Неподдерживаемая операция.");
    }
  }
}

function runtimeId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
}
