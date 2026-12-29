import { EventEmitter } from 'node:events';
import type { Decision } from './types.ts';
import { RemoraError } from './types.ts';

const ASK_FOR_MS = 30 * 60_000;
const KEEP_RESULT_MS = 15 * 60_000;
export const GRANT_MS = 15 * 60_000;

export type Answer = 'yes' | 'no' | 'while';
export type JobKind = 'approval' | 'handoff';

export interface Request {
  agent: string;
  service: string;
  kind: JobKind;
  /** One line: what will happen. */
  title: string;
  /** For the record: the same without anything that could be private. */
  action: string;
  /** Everything else worth knowing before saying yes. */
  detail: string;
}

interface Job<T = unknown> extends Request {
  id: number;
  askedAt: number;
  state: 'asking' | 'running' | 'done';
  settled: Promise<T>;
  answer: (answer: Answer) => void;
}

export type JobView = Pick<Job, 'id' | 'askedAt' | 'state'> & Request;

/** Where requests wait for a person. In memory only: when the daemon goes, so do they. */
export class Desk extends EventEmitter<{ changed: [] }> {
  readonly #jobs = new Map<number, Job>();
  readonly #grants = new Map<string, number>();
  #next = 1;

  #view = ({ id, askedAt, state, agent, service, kind, title, action, detail }: Job): JobView => ({
    id,
    askedAt,
    state,
    agent,
    service,
    kind,
    title,
    action,
    detail,
  });

  asking(): JobView[] {
    return [...this.#jobs.values()].filter((job) => job.state === 'asking').map(this.#view);
  }

  granted(agent: string, service: string): boolean {
    return (this.#grants.get(`${agent}\0${service}`) ?? 0) > Date.now();
  }

  /** Puts a request on the desk. `run` happens only after a yes, and only once. */
  submit<T>(request: Request, run: () => Promise<T>): Job<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    promise.catch(() => {});
    const id = this.#next++;
    const expire = setTimeout(() => job.answer('no'), ASK_FOR_MS);
    const job: Job<T> = {
      ...request,
      id,
      askedAt: Date.now(),
      state: 'asking',
      settled: promise,
      answer: (answer) => {
        if (job.state !== 'asking') return;
        clearTimeout(expire);
        const finish = () => {
          job.state = 'done';
          setTimeout(() => this.#jobs.delete(id), KEEP_RESULT_MS).unref();
        };
        if (answer === 'no') {
          finish();
          reject(new RemoraError('REFUSED', `You may not do this: ${request.title}`));
        } else {
          if (answer === 'while' && request.kind === 'approval') {
            this.#grants.set(`${request.agent}\0${request.service}`, Date.now() + GRANT_MS);
          }
          job.state = 'running';
          run().then(resolve, reject).finally(finish);
        }
        this.emit('changed');
      },
    };
    expire.unref();
    this.#jobs.set(id, job as Job);
    this.emit('changed');
    return job;
  }

  answer(id: number, answer: Answer): JobView {
    const job = this.#jobs.get(id);
    if (!job || job.state !== 'asking') {
      throw new RemoraError('ERROR', `Nothing with the number ${id} is waiting.`);
    }
    job.answer(answer);
    return this.#view(job);
  }

  /** The request is no longer wanted, for example because the program that sent it has gone. */
  drop(id: number): void {
    this.#jobs.get(id)?.answer('no');
  }

  /** Waits a while for a job. A person can take longer than an agent's shell allows. */
  async wait<T>(job: Job<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new RemoraError(
            'WAITING',
            `A person has to ${job.kind === 'handoff' ? 'do this' : 'approve this'}: ${job.title}\n` +
              `Tell them to run: remora approve\nThen run: remora wait ${job.id}`,
          ),
        );
      }, ms);
    });
    try {
      return await Promise.race([job.settled, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  find(id: number, agent: string): Job {
    const job = this.#jobs.get(id);
    if (!job || job.agent !== agent) {
      throw new RemoraError('ERROR', `Nothing with the number ${id}. It may have run out.`);
    }
    return job;
  }

  /** Runs something now, after a person agrees, or never. */
  async gate<T>(
    decision: Decision,
    request: Request,
    waitMs: number,
    run: () => Promise<T>,
  ): Promise<T> {
    if (decision === 'never') {
      throw new RemoraError('REFUSED', `The rules don't allow this: ${request.title}`);
    }
    if (decision === 'allow' || this.granted(request.agent, request.service)) return run();
    return this.wait(this.submit(request, run), waitMs);
  }

  clear(): void {
    for (const job of this.#jobs.values()) job.answer('no');
    this.#jobs.clear();
    this.#grants.clear();
    this.emit('changed');
  }
}
