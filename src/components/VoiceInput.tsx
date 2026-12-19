import { useEffect, useRef, useState } from 'react';
import { store } from '../state/store';
import { draftKey } from '../state/prefs';
import { useLiveCapture, type Preview } from '../voice/live';
import { defaultAsr, validateAsr } from '../voice/asr';
import { captureErrorMessage, micUnavailableMessage } from '../voice/captureError';
import { activeDictationSegments, SegmentedCapture } from '../voice/capture';
import { dictationJournal, dictationScope, type DictationSegment } from '../voice/journal';
import { TranscriptionQueue } from '../voice/transcriptionQueue';
import { asrRetryFailure, failureText } from '../ui/failure';
import {incident} from '../diagnostics/incidents';
import { microphoneConstraints } from '../voice/microphone';
import { VoiceWaveform } from './VoiceWaveform';
import { Icon } from './Icon';
type Phase = 'idle' | 'requesting' | 'preparing' | 'recording' | 'transcribing';
export function VoiceInput({ disabled, onActiveChange, draftTarget, holdForRecovery = false }: {
    disabled: boolean;
    onActiveChange?: (active: boolean) => void;
    /** Durable scoped input other than the main prompt (e.g. a question answer). */
    draftTarget?: string;
    /** A question must not close while its unsent audio still needs recovery. */
    holdForRecovery?: boolean;
}) {
    const [phase, setPhase] = useState<Phase>('idle');
    const [error, setError] = useState('');
    const [recognitionError, setRecognitionError] = useState('');
    const [recovering,setRecovering]=useState('');
    const [preview,setPreview]=useState<Preview|null>(null);
    const [seconds, setSeconds] = useState(0);
    const [pending, setPending] = useState<DictationSegment[]>([]);
    const [noVad, setNoVad] = useState(false);
    const level = useRef(0);
    const epoch = useRef(0), alive = useRef(true);
    // Звук этой сессии разбирается сам при первом возвращении к ней — один раз на
    // черновик, чтобы неудачная попытка не превращалась в бесконечный цикл.
    const autoRecover = useRef<string | null>(null);
    const capture = useRef<SegmentedCapture | null>(null);
    const audio = useRef<AudioContext | null>(null);
    const queue = useRef<TranscriptionQueue | null>(null);
    const workspace = store.state.prefs.workspaceKey ?? store.state.prefs.endpoint;
    const selectedKey = draftTarget ?? draftKey(store.state.activeSessionId, store.state.directory);
    // Pin the prompt recorder, not the visible chat. Permission requests, question
    // answers, workspace changes and unmount still have their original cleanup.
    const [owner, setOwner] = useState<{workspace:string; key:string} | null>(null);
    const key = phase !== 'idle' && draftTarget === undefined && owner?.workspace === workspace ? owner.key : selectedKey;
    const scope = dictationScope(workspace, key);
    const currentScope = useRef(scope);
    currentScope.current = scope;
    useEffect(() => onActiveChange?.(phase !== 'idle' || (holdForRecovery && pending.length > 0)), [phase, holdForRecovery, pending.length, onActiveChange]);
    const refresh = async () => {
        const records = await dictationJournal.list(scope);
        const saved = records.filter(s => !activeDictationSegments().has(s.id));
        if (alive.current && currentScope.current === scope)
            setPending(saved);
        return saved;
    };
    const processor = () => {
        if (queue.current)
            return queue.current;
        queue.current = new TranscriptionQueue(dictationJournal, scope, {
            append: async (segment, text) => {
                await store.appendDictation(segment.workspace, segment.draft, text, segment.id);
                if (alive.current && currentScope.current===scope) setPreview(old=>old?.id===segment.id?null:old);
            },
            refine: draftTarget === undefined ? (segment, expected, replacement) => {
                if (alive.current && currentScope.current === scope)
                    store.refineDictation(segment.workspace, segment.draft, expected, replacement);
            } : undefined,
            tail: segment => {
                const prefs = store.state.prefs;
                return ((prefs.workspaceKey ?? prefs.endpoint) === segment.workspace ? prefs.drafts : prefs.endpointState?.[segment.workspace]?.drafts)?.[segment.draft] ?? '';
            },
        }, message => {
            if (!alive.current || currentScope.current !== scope)
                return;
            setRecognitionError(message ?? '');
            void refresh().catch(e => setError(String(e)));
        });
        return queue.current;
    };
    useEffect(() => {
        alive.current = true;
        void refresh().then(saved => {
            // Переход в другую сессию не отменяет надиктованное здесь: звук остаётся за
            // этим черновиком, поэтому по возвращении он распознаётся сам. Раньше
            // приложению было нужен клик «Восстановить диктовку», а пока он не сделан —
            // микрофон заблокирован; владелец воспринимал это как ошибку и пересказывал
            // всё заново. Кнопка остаётся запасным путём, если сервис не ответил.
            if (!alive.current || currentScope.current !== scope || capture.current) return;
            if (saved.length && autoRecover.current !== scope) {
                autoRecover.current = scope;
                void retry();
            }
        }).catch(e => { if (alive.current)
            setError(String(e)); });
        return () => {
            epoch.current++;
            alive.current = false;
            queue.current?.dispose();
            queue.current = null;
            void capture.current?.finish();
            capture.current = null;
            void audio.current?.close().catch(() => { });
            audio.current = null;
        };
        // Captured audio belongs to the original draft; navigating never moves it.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [scope]);
    useEffect(() => { setPhase('idle'); setPreview(null); setPending([]); setError(''); setRecognitionError(''); }, [scope]);
    const finish = () => {
        if (capture.current) {
            setPhase('transcribing');
            void capture.current.finish({ preserveTail: true });
        }
    };
    const cancel = () => {
        // Permission cancellation has no audio. Once recording begins, stopping
        // preserves already recognized text and the durable pending audio.
        if (capture.current) {
            finish();
            return;
        }
        epoch.current++;
        queue.current?.dispose();
        queue.current = null;
        void audio.current?.close().catch(() => { });
        audio.current = null;
        setPhase('idle');
        void refresh().catch(e => setError(String(e)));
    };
    const start = async () => {
        const settings = { ...(store.state.prefs.asr ?? defaultAsr) }, problem = validateAsr(settings);
        if (problem) {
            setError(problem);
            store.setUi({ settingsOpen: true });
            return;
        }
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
            setError(micUnavailableMessage());
            return;
        }
        delete settings.livePreview;
        setPreview(null);
        const operation = ++epoch.current, active = () => alive.current && epoch.current === operation && currentScope.current === scope;
        setError(''); setRecognitionError('');
        setSeconds(0); level.current = 0;
        setNoVad(false);
        setOwner(null);
        setPhase('requesting');
        // Resume while still in the user's click gesture; never await WebKit's
        // sometimes unresolved resume promise before starting actual recording.
        let context: AudioContext | null = null;
        try {
            context = new AudioContext();
            audio.current = context;
            void context.resume().catch(() => { });
        }
        catch {
            context = null;
        }
        let stream: MediaStream | null = null;
        let storageReady = false;
        // The microphone is requested only after the recovery check below: a
        // pending dictation must never be met by an open microphone.
        let streamPromise: Promise<MediaStream> | null = null;
        try {
            // Journal and recovery check first: a pending dictation must not be
            // followed by an open microphone. Then the microphone opens at once.
            const live = draftTarget===undefined ? useLiveCapture(settings) : Promise.resolve(false);
            await dictationJournal.ready();
            storageReady = true;
            const saved = await dictationJournal.list(scope);
            if (saved.length) {
                if (active()) { setPending(saved); setPhase('idle'); setError('Есть сохранённая диктовка. Восстановите её или удалите звук перед новой записью.'); }
                void context?.close().catch(() => {});
                return;
            }
            if (!active()) { void context?.close().catch(() => { }); return; }
            // Start the real recorder as soon as microphone access is granted.
            streamPromise = navigator.mediaDevices.getUserMedia(microphoneConstraints());
            streamPromise.catch(() => undefined);
            try {
                stream = await streamPromise;
                // Optional preview discovery must never delay the first sample.
                if (await Promise.race([live, Promise.resolve(false)])) settings.livePreview=true;
            }
            catch (microphone) {
                void context?.close().catch(() => { });
                if (active()) {
                    capture.current = null; audio.current = null;
                    setPhase('idle');
                    setError(captureErrorMessage(microphone));
                }
                return;
            }
            if (!active()) {
                stream.getTracks().forEach(t => t.stop());
                void context?.close().catch(() => { });
                return;
            }
            if (draftTarget === undefined) setOwner({workspace,key});
            setPhase('preparing');
            const work = processor();
            const recording = new SegmentedCapture(stream, context, dictationJournal, workspace, key, settings, {
                preview: value=>{if(active())setPreview(value);},
                ready: () => { if (active()) setPhase('recording'); },
                interrupted: () => { if (active()) setPhase(previous => previous === 'recording' ? 'preparing' : previous); },
                progress: (time, amplitude, vad) => { if (active()) {
                    setSeconds(time);
                    setNoVad(time >= 3 && !vad);
                    level.current = amplitude;
                } },
                segmentReady: () => { void work.drain(); if (active())
                    void refresh().catch(e => setError(String(e))); },
                error: message => { incident('voice.capture'); if (active())
                    setError(message); },
                stopped: () => {
                    if (active()) {
                        capture.current = null;
                        audio.current = null;
                        setPhase('transcribing');
                    }
                    void work.drain().finally(() => {
                        work.endCapture();
                        if (active()) {
                            setPhase('idle');
                            void refresh().catch(e => setError(String(e)));
                        }
                    });
                },
            });
            capture.current = recording;
            recording.start();
            work.beginCapture();
        }
        catch (e) {
            incident('voice.capture');
            if (stream) stream.getTracks().forEach(t => t.stop());
            else void streamPromise?.then(late => late.getTracks().forEach(t => t.stop())).catch(() => undefined);
            void context?.close().catch(() => { });
            if (active()) {
                capture.current = null;
                audio.current = null;
                setPhase('idle');
                setError(storageReady ? captureErrorMessage(e) : "Не удалось подготовить локальное хранилище диктовки. Запись не начата.");
            }
        }
    };
    const retry = async (skip?:string) => {
        if(skip && (phase!=='idle' || !window.confirm('Удалить только один нераспознанный фрагмент и продолжить? Его звук нельзя будет восстановить. Остальная запись сохранится.')))return;
        setError(''); setRecognitionError('');setRecovering(scope);
        try {
            if(skip)await queue.current?.skipUnrecognized(skip,activeDictationSegments());
            else await processor().retry(activeDictationSegments());
            if(alive.current && currentScope.current===scope)await refresh();
        }
        catch (e) {
            if(alive.current && currentScope.current===scope)setError(e instanceof Error ? e.message : String(e));
        } finally {
            if(alive.current)setRecovering(current=>current===scope?'':current);
        }
    };
    const discard = async () => {
        if (phase !== 'idle' || !window.confirm('Удалить нераспознанный звук? Готовый текст останется в черновике.'))
            return;
        queue.current?.dispose();
        queue.current = null;
        try {
            for (const segment of pending)
                await dictationJournal.remove(segment.id);
            await refresh();
            setError(''); setRecognitionError('');
        }
        catch (e) {
            setError(String(e));
        }
    };
    const shownError = error || recognitionError;
    const emptyId = queue.current?.unrecognized;
    const recoverable = pending.length > 0 && (phase === 'idle' || !!shownError);
    return <div className="voice-control">
    {(shownError || recoverable) && <div className={`voice-error ${shownError ? '' : 'voice-saved'}`} role={shownError ? 'alert' : 'status'}>
      {shownError && <><span>{shownError}</span>{!emptyId && <span className="voice-error-advice">{failureText(asrRetryFailure(pending.length))}</span>}<button onClick={() => {setError('');setRecognitionError('');}} aria-label="Закрыть ошибку микрофона">×</button></>}
      {recoverable && <div className="voice-recovery">
        {recovering===scope ? <span>Восстанавливаю диктовку. Осталось фрагментов: {pending.length}</span> : <>
        <span>Сохранённый звук: {pending.length}</span>
        <button type="button" className="btn" onClick={() => void retry()}>Восстановить диктовку</button>
        {phase==='idle' && emptyId && pending[0]?.id===emptyId && <button type="button" className="btn" onClick={()=>void retry(emptyId)}>Пропустить один фрагмент</button>}
        {phase === 'idle' && !emptyId && <button type="button" className="icon-btn" aria-label="Удалить сохранённую диктовку" onClick={() => void discard()}><Icon name="close"/></button>}
        </>}
      </div>}
    </div>}
    {preview && key===selectedKey && phase==='recording' && <div className="voice-preview" aria-label="Предварительное распознавание" dir="auto">{preview.text}</div>}
    {phase === 'idle' ? <button className="icon-btn" title="Надиктовать" aria-label="Надиктовать" disabled={disabled || pending.length > 0} onClick={() => void start()}><Icon name="mic"/></button> :
            <div className="voice-recording" role="status" aria-label="Надиктовка">
        {phase === 'recording' ? <>
          <VoiceWaveform level={level}/>
          <span className="voice-ready" role="status">{key !== selectedKey ? 'Диктовка в исходный чат' : 'Можно говорить'}</span>
          <span className="voice-timer" title={noVad ? 'Автостоп по тишине недоступен. Остановите запись вручную.' : 'Запись остановится после минуты тишины'}>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
          <button className="voice-finish voice-stop icon-btn" aria-label="Остановить диктовку" title="Остановить запись и распознать" onClick={finish}><Icon name="stop" size={14}/></button>
        </> : <>
          <button className="voice-cancel icon-btn" aria-label={phase === 'transcribing' ? 'Прекратить ожидание распознавания' : 'Отменить диктовку'} title={phase === 'transcribing' ? 'Остановить ожидание' : 'Отменить'} onClick={cancel}><Icon name="close"/></button>
          <div className="voice-preparing">
            {phase === 'transcribing' && <span className="voice-preparing-bars" aria-hidden="true"><i/><i/><i/><i/><i/></span>}
            <span className="voice-preparing-text">
              <b>{phase === 'requesting' ? 'Подключаю микрофон…' : phase === 'preparing' ? (seconds>=2 ? 'Жду звук микрофона…' : 'Готовлю запись…') : 'Распознаю…'}</b>
              <small>{key !== selectedKey ? 'Диктовка в исходный чат' : phase === 'transcribing' ? 'Последние фрагменты' : seconds>=2 ? 'Пока не говорите. Если нет сигнала — выберите другой микрофон в настройках диктовки.' : 'Пока не говорите'}</small>
            </span>
          </div>
        </>}
      </div>}
  </div>;
}
