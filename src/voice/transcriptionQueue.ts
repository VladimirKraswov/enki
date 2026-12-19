import {incident} from '../diagnostics/incidents';
import { technicalSpeech } from './live';
import { transcribeAudio } from './asr';
import { isDigitalSilence } from './silence';
import type { DictationSegment, DictationStorage } from './journal';
import { canRefine, refineSeam, transcribeSeam } from './refinement';
/** Only remove a multiword seam from deliberately overlapping audio. Never
 * deduplicate natural pauses or normal repetitions within a spoken fragment. */
export function withoutOverlap(previous: string, next: string, overlap: boolean): string {
    if (!overlap)
        return next;
    const words = (text: string) => [...text.matchAll(/[\p{L}\p{N}]+/gu)];
    const left = words(previous.slice(-1500)), right = words(next);
    for (let n = Math.min(8, left.length, right.length); n >= 2; n--) {
        const a = left.slice(-n).map(w => w[0].toLocaleLowerCase('ru')).join(' ');
        const b = right.slice(0, n).map(w => w[0].toLocaleLowerCase('ru')).join(' ');
        if (a.length >= 8 && a === b)
            return next.slice(right[n - 1].index! + right[n - 1][0].length).replace(/^[\s,.;:!?…—-]+/u, '');
    }
    return next;
}
export interface DictationDelivery {
    append(segment: DictationSegment, text: string): void | Promise<void>;
    tail(segment: DictationSegment): string;
    refine?(segment: DictationSegment, expected: string, replacement: string): void;
}
type Delivered = { segment: DictationSegment; before: string; after: string; text: string };
export class TranscriptionQueue {
    private running?: Promise<void>;
    private blocked = false;
    private emptyId?:string;
    get unrecognized(){return this.emptyId;}
    private requested = false;
    private disposed = false;
    private retrying?: Promise<void>;
    private cancel = new AbortController();
    private previous?: Delivered;
    private lastAppend?: {group:string;sequence:number;text:string;after:string};
    private proposed?: { left: Delivered; right: Delivered };
    private refining?: AbortController;
    private live = false;
    constructor(private storage: DictationStorage, private scope: string, private delivery: DictationDelivery, private changed: (error?: string) => void, private transcribe = transcribeAudio, private seam = transcribeSeam) { }
    beginCapture() {
        this.lastAppend = undefined;
        this.previous = this.proposed = undefined;
        this.refining?.abort();
        this.live = true;
    }
    endCapture() {
        this.live = false;
        this.previous = undefined;
    }
    private record(delivered: Delivered) {
        const left = this.previous, right = delivered;
        this.previous = delivered.text && canRefine(delivered.segment) ? delivered : undefined;
        this.proposed = undefined;
        if (!left || !this.previous || left.after !== right.before || !right.segment.overlap
            || right.segment.overlapMs === undefined || left.segment.group !== right.segment.group
            || left.segment.sequence + 1 !== right.segment.sequence) return;
        this.proposed = { left, right };
    }
    private launchRefinement() {
        const proposal = this.proposed;
        this.proposed = undefined;
        if (!proposal || this.refining || this.disposed || this.blocked || !this.delivery.refine) return;
        const { left, right } = proposal;
        if (this.delivery.tail(right.segment) !== right.after) return;
        const controller = new AbortController();
        this.refining = controller;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3500)]);
        void this.seam(left.segment, right.segment, signal).then(text => {
            if (signal.aborted || this.disposed || this.delivery.tail(right.segment) !== right.after) return;
            const revised = refineSeam(left.text, right.text, text);
            if (revised !== undefined) {
                this.delivery.refine?.(right.segment, right.after, [left.before, revised].filter(Boolean).join(' '));
                // The right-hand text now belongs to a revised pair; do not use its stale offsets again.
                if (this.previous === right) this.previous = undefined;
            }
        }).catch(() => { if(!controller.signal.aborted) incident('voice.seam'); }).finally(() => { this.refining = undefined; });
    }
    drain(): Promise<void> {
        if (this.running) {
            this.requested = true;
            return this.running;
        }
        if (this.blocked || this.disposed)
            return Promise.resolve();
        this.running = this.drainAll();
        return this.running;
    }
    private async drainAll() {
        // A stop arriving while list() is pending must await the re-read too.
        try {
            do {
                this.requested = false;
                await this.run();
            } while (this.requested && !this.blocked && !this.disposed);
        } finally {
            this.running = undefined;
        }
    }
    private async run() {
        try {
            while (!this.disposed) {
                const segments = await this.storage.list(this.scope);
                // Never pass an earlier recording still waiting for its stop event.
                const segment = segments[0];
                if (!segment || !segment.complete) {
                    this.launchRefinement();
                    return;
                }
                // A fresh completed clip always takes precedence over an optional seam.
                this.refining?.abort();
                this.proposed = undefined;
                if (!segment.parts.some(p => p.size)) {
                    await this.storage.remove(segment.id);
                    continue;
                }
                const fresh = segment.text === undefined;
                if (segment.text === undefined) {
                    await this.storage.put(segment); // durable before any network upload
                    const audio = new Blob(segment.parts, { type: segment.mime });
                    const silent = (this.live || !!segment.voiced) && await isDigitalSilence(audio);
                    if (this.disposed) return;
                    let nonSpeech=false;
                    const text = silent ? '' : await this.transcribe(audio, segment.settings, this.cancel.signal, { allowEmpty: true, onNonSpeech:()=>{nonSpeech=true;} }).catch(error=>{
                        if(!this.cancel.signal.aborted) incident('voice.asr');
                        throw error;
                    });
                    if (this.disposed)
                        return;
                    if(!text.trim() && segment.voiced && !silent && !nonSpeech){
                        incident('voice.empty');
                        this.emptyId=segment.id;
                        throw Error('Не удалось разобрать один фрагмент. Звук сохранён.');
                    }
                    const prior=this.lastAppend;
                    const adjacent=prior && prior.group===segment.group && prior.sequence+1===segment.sequence
                        && prior.after===this.delivery.tail(segment) && segment.overlap && (segment.overlapMs??0)>0;
                    segment.text = withoutOverlap(prior?.text??'', segment.settings.livePreview ? technicalSpeech(text) : text, !!adjacent);
                    await this.storage.put(segment);
                }
                if (this.disposed)
                    return;
                // append persists a receipt with the draft before audio can be removed.
                const before = this.delivery.tail(segment);
                await this.delivery.append(segment, segment.text);
                const after = [before, segment.text].filter(Boolean).join(' ');
                this.lastAppend=this.delivery.tail(segment)===after ? {group:segment.group,sequence:segment.sequence,text:segment.text,after} : undefined;
                if (this.live && fresh && this.delivery.refine && this.delivery.tail(segment) === after)
                    this.record({ segment, before, after, text: segment.text });
                else this.previous = undefined;
                await this.storage.remove(segment.id);
                this.changed();
            }
        }
        catch (error) {
            if (!this.disposed) {
                incident('voice.queue');
                this.blocked = true;
                this.changed(error instanceof Error ? error.message : String(error));
            }
        }
    }
    async skipUnrecognized(id:string,active:ReadonlySet<string>){
        if(this.disposed || this.retrying || this.running || this.live || !this.blocked || this.emptyId!==id)return;
        const [first]=await this.storage.list(this.scope);
        if(this.disposed || this.retrying || this.running || this.emptyId!==id || first?.id!==id || active.has(id)
            || !first.complete || first.text!==undefined)return;
        this.emptyId=undefined;
        await this.storage.remove(id);
        return this.retry(active);
    }
    retry(active: ReadonlySet<string> = new Set()): Promise<void> {
        if (this.retrying)
            return this.retrying;
        const attempt = this.restore(active);
        this.retrying = attempt;
        void attempt.then(() => { this.retrying = undefined; }, () => { this.retrying = undefined; });
        return attempt;
    }
    private async restore(active: ReadonlySet<string>) {
        if (this.disposed)
            return;
        this.blocked = true;
        this.requested = false;
        await this.running;
        this.emptyId=undefined;
        if (this.disposed)
            return;
        for (const segment of await this.storage.list(this.scope)) {
            if (active.has(segment.id))
                continue;
            segment.complete = true;
            await this.storage.put(segment);
        }
        this.blocked = false;
        return this.drain();
    }
    dispose() {
        this.disposed = true;
        this.previous = this.proposed = undefined;
        this.refining?.abort();
        this.cancel.abort();
    }
}
