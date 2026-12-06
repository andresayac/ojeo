import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  api,
  audienceLabel,
  chat,
  errorText,
  type AiUsage,
  type ChatChange,
  type ChatEvent,
  type CreateOptions,
  type DashboardSummary,
  type Look,
  type Plan,
  type Proposal,
  type SharedTemplate,
  type TeamTemplate,
  type WizardChoices,
} from '../api';
import { STARTER_FORMATS, STARTER_LAYOUTS, Wireframe } from './Wireframe';
import { currentLanguage, t, translateError, type MessageKey } from '../i18n';
import { noticeText } from '../notices';
import { Link, useNavigate } from '../router';
import { useTab, useTabBusy } from '../tabs';
import { AppWindow, Check, TriangleAlert } from 'lucide-react';
import { FilesPanel } from './FilesPanel';
import { ErrorText, formatUsd, Icon, Notice } from '../ui';
import { StepMark, toolLabel } from './ChatPanel';
import { LookPicker, useDesignChoices } from './LookPicker';
import { PlanCard, ProposalList } from './PlanCard';

/**
 * Creating a dashboard, step by step: how to start, where the data comes
 * from, the look, and a draft the assistant builds. The assistant explains
 * its plan in plain words before building, and the person corrects it.
 */

type Step = 'start' | 'data' | 'look' | 'draft';
const STEPS: Step[] = ['start', 'data', 'look', 'draft'];
type Start = NonNullable<WizardChoices['start']>;
const START_KINDS: Start[] = ['describe', 'report', 'template', 'explore'];
/** A dashboard of the team, a template another team shares with it, or a common layout. */
type Template = { dashboard: string; title: string } | { shared: string; title: string; team: string } | { starter: string };

const ACCEPT = '.xlsx,.csv,.pdf,image/png,image/jpeg,image/gif,image/webp';
const MAX_FILE = 10 * 1024 * 1024;
const MAX_IMAGE = 5 * 1024 * 1024;
/** Kept per conversation, in this browser tab; signing out forgets them all. */
const store = (conv: string) => `create-wizard:${conv}`;

/** What the wizard keeps across a reload of the page. The attached file itself is not kept. */
interface Saved {
  conv: string | null;
  step: Step;
  start: Start;
  text: string;
  template: Template | null;
  proposals: Proposal[] | null;
  chosen: number | null;
  connection: string;
  plan: Plan | null;
  /** What the plan was made for: going back and changing it asks for a new plan. */
  planFor: string;
  look: Look;
  fileName: string;
  /** Which file: its name, size and date, so another file with the same name asks for a new plan. */
  fileKey: string;
  fileSent: boolean;
  /** The file uploaded to the conversation, kept so a plan tried again does not upload it again. */
  uploaded: { key: string; id: string } | null;
}

const fresh = (): Saved => ({
  conv: null,
  step: 'start',
  start: 'describe',
  text: '',
  template: null,
  proposals: null,
  chosen: null,
  connection: '',
  plan: null,
  planFor: '',
  look: {},
  fileName: '',
  fileKey: '',
  fileSent: false,
  uploaded: null,
});

function load(conv: string | null): Saved | null {
  if (!conv) return null;
  try {
    const saved = JSON.parse(sessionStorage.getItem(store(conv)) ?? 'null') as Partial<Saved> | null;
    return saved && saved.conv === conv ? { ...fresh(), ...saved } : null;
  } catch {
    return null;
  }
}

const fileKeyOf = (f: File) => `${f.name}:${f.size}:${f.lastModified}`;

/** What the assistant is doing in the turn that runs now. */
interface Live {
  steps: { id: string; name: string; ok: boolean | null }[];
  progress: string;
  text: string;
  notices: string[];
  error: string;
}
const idle = (): Live => ({ steps: [], progress: '', text: '', notices: [], error: '' });
const HIDDEN_TOOLS = new Set(['submit_plan', 'submit_proposals']);

export function CreateWizard({
  conversation,
  initial,
  template,
  from,
  theme,
}: {
  conversation: string | null;
  /** A description written elsewhere (the question box on the home page), to start from. */
  initial?: string | null | undefined;
  /** A template another team shares, chosen in the library, to start from. */
  template?: string | null | undefined;
  /** A dashboard of the team, chosen as a template in the library, to start from. */
  from?: string | null | undefined;
  theme: 'light' | 'dark';
}) {
  const navigate = useNavigate();
  const [restored] = useState(() => load(conversation));
  /** Another team's template to start from, for a new wizard only (the page is drawn anew for another one). */
  const startTemplate = useRef(restored ? null : (template ?? null));
  /** The team's dashboard to start from, likewise. */
  const startFrom = useRef(restored ? null : (from ?? null));
  /** The template gallery: the team's templates and those other teams share. */
  const [gallery, setGallery] = useState<{ team: TeamTemplate[]; shared: SharedTemplate[] } | null>(null);
  const [s, setS] = useState<Saved>(() => restored ?? { ...fresh(), text: (initial ?? '').slice(0, 4000) });
  const set = (patch: Partial<Saved>) => setS((cur) => ({ ...cur, ...patch }));
  // The organization's design systems, offered with the look.
  const designChoices = useDesignChoices(s.step === 'look');
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState('');
  const [options, setOptions] = useState<CreateOptions | null>(null);
  const [usage, setUsage] = useState<AiUsage | null>(null);
  const [dashboards, setDashboards] = useState<DashboardSummary[]>([]);
  const [correction, setCorrection] = useState('');
  /** The assistant (or the upload before it) at work: set at once, so a second click cannot start another. */
  const [running, setRunning] = useState(false);
  const busy = useRef(false);
  useTabBusy(running);
  const [live, setLive] = useState<Live>(idle);
  const [error, setError] = useState('');
  const abort = useRef<AbortController | null>(null);
  // Coming back to a wizard as it was left (a reload) does not start a plan by itself again.
  const autoPlanned = useRef(restored !== null);
  /** The conversation, as soon as it exists: a step may create it and go on in the same call. */
  const convRef = useRef<string | null>(s.conv);
  /** The conversation being created, so two steps at once create one. */
  const creating = useRef<Promise<string> | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const shownStep = useRef(s.step);

  useEffect(() => {
    chat.status().then(setUsage, () => setUsage(null));
    chat.createOptions().then(
      (o) => {
        setOptions(o);
        setS((cur) => {
          const next = cur.connection || !o.connections[0] ? cur : { ...cur, connection: o.connections[0].name };
          // Opened from another team's template in the library: it is the start, while nothing else was chosen.
          const shared = startTemplate.current ? o.shared_templates.find((x) => x.id === startTemplate.current) : undefined;
          return shared && next.step === 'start' && !next.template ? { ...next, start: 'template', template: { shared: shared.id, title: shared.title, team: shared.team } } : next;
        });
      },
      (err: Error) => setError(err.message),
    );
    Promise.all([api.dashboards('mine', ''), api.dashboards('team', '')]).then(
      ([mine, team]) => {
        const all = new Map<string, DashboardSummary>();
        for (const d of [...mine.dashboards, ...team.dashboards]) all.set(d.name, d);
        setDashboards([...all.values()].sort((a, b) => a.title.localeCompare(b.title)));
        // Opened from a template of the team in the library: it is the start, while nothing else was chosen.
        const chosen = startFrom.current ? all.get(startFrom.current) : undefined;
        if (chosen) setS((cur) => (cur.step === 'start' && !cur.template ? { ...cur, start: 'template', template: { dashboard: chosen.name, title: chosen.title } } : cur));
      },
      () => setDashboards([]),
    );
    // Without the gallery, the templates other teams share are still offered, without their pictures.
    api.templates().then(setGallery, () => setGallery(null));
    return () => abort.current?.abort();
  }, []);

  // Coming back from a link with a conversation this tab does not remember: show its last plan.
  useEffect(() => {
    if (!conversation || s.conv === conversation) return;
    chat.get(conversation).then(
      (c) => {
        const plan = [...c.items].reverse().find((i) => i.kind === 'plan');
        const proposals = [...c.items].reverse().find((i) => i.kind === 'proposals');
        const change = c.items.find((i) => i.kind === 'change');
        if (change && change.kind === 'change') {
          navigate(`/d/${encodeURIComponent(change.dashboard)}?version=draft&chat=${encodeURIComponent(c.id)}`, { replace: true });
          return;
        }
        convRef.current = c.id;
        setS({
          ...fresh(),
          conv: c.id,
          step: plan ? 'data' : 'start',
          start: plan ? 'describe' : proposals ? 'explore' : 'describe',
          plan: plan && plan.kind === 'plan' ? plan.plan : null,
          planFor: plan ? 'restored' : '',
          proposals: proposals && proposals.kind === 'proposals' ? proposals.proposals : null,
        });
      },
      () => navigate('/new', { replace: true }),
    );
    // Only another conversation in the address restores: the wizard's own state changes with every step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation]);

  useEffect(() => {
    if (!s.conv) return;
    try {
      sessionStorage.setItem(store(s.conv), JSON.stringify(s));
    } catch {
      // A private window may refuse to store; the wizard works without it.
    }
  }, [s]);

  // A new step: its question takes the focus, so a screen reader starts there (not on the first draw).
  useEffect(() => {
    if (shownStep.current === s.step) return;
    shownStep.current = s.step;
    heading.current?.focus();
  }, [s.step]);

  /** What the plan is made for; a change here (another connection, another file) asks for a new plan. */
  const planKey = JSON.stringify([s.start, s.text.trim(), s.template, s.chosen, s.fileKey || s.fileName, s.connection]);
  /** The team's dashboards that are not templates: still a start, folded under the gallery. */
  const others = dashboards.filter((d) => !gallery?.team.some((x) => x.name === d.name));
  const sharedChoices: SharedTemplate[] =
    gallery?.shared ?? (options?.shared_templates ?? []).map((x) => ({ ...x, shared_by: null, shared_at: '', description: null, layout: [] }));
  /** The plan on screen is for the choices made now. */
  const planCurrent = s.plan !== null && (s.planFor === planKey || s.planFor === 'restored');

  const choices = (phase: WizardChoices['phase']): WizardChoices => ({
    phase,
    start: s.start,
    ...(s.connection ? { connection: s.connection } : {}),
    ...(s.start === 'template' && s.template
      ? { template: 'dashboard' in s.template ? { dashboard: s.template.dashboard } : 'shared' in s.template ? { shared: s.template.shared } : { starter: s.template.starter } }
      : {}),
    ...(phase === 'build' ? { look: s.look } : {}),
  });

  const ensureConversation = (): Promise<string> => {
    if (convRef.current) return Promise.resolve(convRef.current);
    creating.current ??= chat.create(undefined, 'create').then(
      ({ id }) => {
        convRef.current = id;
        set({ conv: id });
        navigate(`/new?chat=${encodeURIComponent(id)}`, { silent: true });
        return id;
      },
      (err: unknown) => {
        creating.current = null;
        throw err;
      },
    );
    return creating.current;
  };

  /** Runs one action of the assistant at a time; busy from the first moment, so nothing starts twice. */
  const act = async (run: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setRunning(true);
    setError('');
    try {
      await run();
    } finally {
      busy.current = false;
      setRunning(false);
    }
  };

  /** Runs one turn of the assistant and reports what it delivered. */
  const turn = async (
    text: string,
    phase: WizardChoices['phase'],
    files: string[] = [],
  ): Promise<{ plan?: Plan; proposals?: Proposal[]; change?: ChatChange } | null> => {
    setLive(idle());
    const controller = new AbortController();
    abort.current = controller;
    const got: { plan?: Plan; proposals?: Proposal[]; change?: ChatChange } = {};
    let freshProgress = true;
    const onEvent = (e: ChatEvent) => {
      switch (e.type) {
        case 'block':
          if (e.kind === 'progress') freshProgress = true;
          return;
        case 'progress':
          setLive((l) => ({ ...l, progress: freshProgress ? e.delta : l.progress + e.delta }));
          freshProgress = false;
          return;
        case 'text':
          setLive((l) => ({ ...l, text: l.text + e.delta }));
          return;
        case 'tool':
          if (!HIDDEN_TOOLS.has(e.name)) setLive((l) => ({ ...l, steps: [...l.steps, { id: e.id, name: e.name, ok: null }] }));
          return;
        case 'tool_done':
          setLive((l) => ({ ...l, steps: l.steps.map((x) => (x.id === e.id ? { ...x, ok: e.ok } : x)) }));
          return;
        case 'plan':
          got.plan = e.plan;
          return;
        case 'proposals':
          got.proposals = e.proposals;
          return;
        case 'change': {
          const { type: _type, ...change } = e;
          got.change = change;
          return;
        }
        case 'usage':
          setUsage((u) => (u ? { ...u, used_usd: e.used_usd, limit_usd: e.limit_usd } : u));
          return;
        case 'notice':
          setLive((l) => ({ ...l, notices: [...l.notices, noticeText(e.code, e.message)] }));
          return;
        case 'error':
          setLive((l) => ({ ...l, error: translateError(e.message, e.code, e.params) }));
          return;
        default:
          return;
      }
    };
    try {
      const id = await ensureConversation();
      await chat.send(id, text, { language: currentLanguage(), wizard: choices(phase) }, onEvent, controller.signal, files);
      // What it said before delivering ("I'll look at the datasets") is not worth keeping next to the result.
      if (got.plan || got.proposals) setLive((l) => ({ ...l, text: '' }));
      return got;
    } catch (err) {
      if (controller.signal.aborted) setLive((l) => ({ ...l, notices: [...l.notices, t('chat.notice.stopped')] }));
      else setError(errorText(err, t('app.error')));
      // What arrived before it broke off (a plan, a draft) still counts.
      return got.plan || got.proposals || got.change ? got : null;
    } finally {
      abort.current = null;
    }
  };

  const explore = () =>
    act(async () => {
      const got = await turn(t('wizard.msg.explore'), 'propose');
      if (got?.proposals) set({ proposals: got.proposals, chosen: null });
    });

  /** The person's first words for the plan, by how they started. */
  const firstMessage = (): string => {
    const note = s.text.trim();
    if (s.start === 'describe') return note;
    if (s.start === 'report') return note || t('wizard.msg.report');
    if (s.start === 'template' && s.template) {
      const name = 'starter' in s.template ? t(`wizard.starter.${s.template.starter}` as MessageKey) : s.template.title;
      return note ? `${t('wizard.msg.template', { name })} ${note}` : t('wizard.msg.template', { name });
    }
    const p = s.chosen !== null ? s.proposals?.[s.chosen] : undefined;
    return p ? `${p.title}. ${p.pitch}${note ? `\n${note}` : ''}` : note;
  };

  const plan = (correctionText?: string) =>
    act(async () => {
      let files: string[] = [];
      const key = s.fileKey;
      if (!correctionText && s.start === 'report' && file && !s.fileSent) {
        if (s.uploaded && s.uploaded.key === key) files = [s.uploaded.id];
        else {
          try {
            const id = await ensureConversation();
            const uploaded = await chat.upload(id, file);
            files = [uploaded.id];
            // Kept, so trying the plan again does not upload the same file again.
            set({ uploaded: { key, id: uploaded.id } });
          } catch (err) {
            setError(errorText(err, t('app.error')));
            return;
          }
        }
      }
      const forKey = planKey;
      const got = await turn(correctionText ?? firstMessage(), 'plan', files);
      if (files.length && got) set({ fileSent: true, fileName: file?.name ?? s.fileName });
      if (got?.plan) {
        set({ plan: got.plan, planFor: forKey });
        setCorrection('');
      }
    });

  const build = () => {
    // A plan made for other choices (another connection) is never built: the data step asks for a new one.
    if (!planCurrent) {
      set({ step: 'data' });
      return;
    }
    return act(async () => {
      set({ step: 'draft' });
      const got = await turn(t('wizard.msg.build'), 'build');
      const conv = convRef.current;
      if (got?.change && conv) {
        try {
          sessionStorage.removeItem(store(conv));
        } catch {
          // ignore
        }
        navigate(`/d/${encodeURIComponent(got.change.dashboard)}?version=draft&chat=${encodeURIComponent(conv)}`, { replace: true });
      }
    });
  };

  // Entering the data step with no plan for the choices made: with one connection, the plan starts at once.
  useEffect(() => {
    if (s.step !== 'data' || running || !options) return;
    if (!planCurrent && options.connections.length === 1 && !autoPlanned.current) {
      autoPlanned.current = true;
      void plan();
    }
    // On entering the step (or when the options arrive) only: a turn ending or a plan going stale later starts nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.step, options]);

  const pickFile = (f: File | null) => {
    setFileError('');
    if (!f) return setFile(null);
    const image = f.type.startsWith('image/');
    if (f.size > (image ? MAX_IMAGE : MAX_FILE)) {
      setFileError(t('wizard.report.tooLarge', { max: image ? '5 MB' : '10 MB' }));
      return setFile(null);
    }
    setFile(f);
    set({ fileName: f.name, fileKey: fileKeyOf(f), fileSent: false });
  };

  const startReady =
    (s.start === 'describe' && s.text.trim().length >= 8) ||
    (s.start === 'report' && (file !== null || s.fileSent)) ||
    (s.start === 'template' && s.template !== null) ||
    (s.start === 'explore' && s.chosen !== null);

  const goData = () => {
    autoPlanned.current = false;
    set({ step: 'data' });
  };

  const overLimit = usage ? usage.enabled && usage.used_usd >= usage.limit_usd : false;
  if (usage && !usage.enabled) {
    return (
      <div className="empty">
        <h2>{t('chat.off.title')}</h2>
        <p className="muted">{t('chat.off.body')}</p>
      </div>
    );
  }

  const current = STEPS.indexOf(s.step);
  /** Under each step, what it is about; once passed, what was chosen in it. */
  const hintOf = (step: Step, i: number): string => {
    if (i < current && step === 'start') return t(`wizard.start.${s.start}` as MessageKey);
    if (i < current && step === 'data' && s.connection) return s.connection;
    return t(`wizard.step.${step}.hint` as MessageKey);
  };

  return (
    <section className="page wizard">
      <nav className="crumbs">
        <Link href="/">{t('dash.back')}</Link>
      </nav>
      <div className="page-head">
        <div className="stack-tight">
          <h1>{t('wizard.title')}</h1>
          <p className="muted">{t('wizard.subtitle')}</p>
        </div>
        <Link href="/assistant" className="btn btn-ghost">
          {t('wizard.freeChat')}
        </Link>
      </div>

      <div className="wizard-layout">
        <ol className="wizard-steps" aria-label={t('wizard.steps')}>
          {STEPS.map((step, i) => {
            const reachable = i < current && step !== 'draft' && !running && (step !== 'look' || planCurrent);
            const inner = (
              <>
                <span className="wizard-step-n" aria-hidden="true">
                  {i < current ? <Icon icon={Check} /> : i + 1}
                </span>
                <span className="wizard-step-text">
                  <span className="wizard-step-name">{t(`wizard.step.${step}` as MessageKey)}</span>
                  <span className="wizard-step-hint">{hintOf(step, i)}</span>
                </span>
              </>
            );
            return (
              <li key={step} className={i < current ? 'done' : i === current ? 'current' : ''} aria-current={i === current ? 'step' : undefined}>
                {reachable ? (
                  <button type="button" onClick={() => set({ step })}>
                    {inner}
                  </button>
                ) : (
                  <span>{inner}</span>
                )}
              </li>
            );
          })}
        </ol>

        <div className="wizard-main">

      <ErrorText>{error}</ErrorText>
      {overLimit && (
        <Notice tone="warn">
          <p>{t('chat.notice.limit')}</p>
        </Notice>
      )}

      {s.step === 'start' && (
        <div className="wizard-body">
          <h2 className="wizard-question" ref={heading} tabIndex={-1}>
            {t('wizard.start.question')}
          </h2>
          <div className="choice-grid starts" role="radiogroup" aria-label={t('wizard.start.question')}>
            {START_KINDS.map((k) => (
              <button key={k} type="button" role="radio" aria-checked={s.start === k} className="choice" onClick={() => set({ start: k })} disabled={running}>
                <strong>{t(`wizard.start.${k}` as MessageKey)}</strong>
                <span className="muted">{t(`wizard.start.${k}.hint` as MessageKey)}</span>
              </button>
            ))}
          </div>

          <div className="panel">
            {s.start === 'describe' && (
              <label className="field">
                <span>{t('wizard.describe.label')}</span>
                <textarea rows={4} maxLength={4000} value={s.text} placeholder={t('wizard.describe.placeholder')} onChange={(e) => set({ text: e.target.value })} />
              </label>
            )}

            {s.start === 'report' && (
              <>
                <label className="field">
                  <span>{t('wizard.report.label')}</span>
                  <input type="file" accept={ACCEPT} onChange={(e) => pickFile(e.target.files?.[0] ?? null)} />
                </label>
                <p className="muted small">{t('wizard.report.hint')}</p>
                {!file && s.fileSent && <p className="small">{t('wizard.report.sent', { name: s.fileName })}</p>}
                <ErrorText small>{fileError}</ErrorText>
                <label className="field">
                  <span>{t('wizard.note.label')}</span>
                  <textarea rows={2} maxLength={4000} value={s.text} placeholder={t('wizard.report.notePlaceholder')} onChange={(e) => set({ text: e.target.value })} />
                </label>
              </>
            )}

            {s.start === 'template' && (
              <>
                {(gallery?.team.length ?? 0) > 0 && (
                  <div className="stack">
                    <h3 className="subhead">{t('wizard.template.gallery')}</h3>
                    <div className="choice-grid" role="radiogroup" aria-label={t('wizard.template.gallery')}>
                      {gallery!.team.map((x) => (
                        <button
                          key={x.name}
                          type="button"
                          role="radio"
                          className="choice tpl-choice"
                          aria-checked={!!s.template && 'dashboard' in s.template && s.template.dashboard === x.name}
                          onClick={() => set({ template: { dashboard: x.name, title: x.title } })}
                        >
                          <Wireframe blocks={x.layout} />
                          <strong>{x.title}</strong>
                          {x.note && <span className="small">{x.note}</span>}
                          <span className="muted small">{x.by ? t('tpl.by', { name: x.by }) : x.area?.name}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {sharedChoices.length > 0 && (
                  <div className="stack">
                    <h3 className="subhead">{t('wizard.template.shared')}</h3>
                    <div className="choice-grid" role="radiogroup" aria-label={t('wizard.template.shared')}>
                      {sharedChoices.map((x) => (
                        <button
                          key={x.id}
                          type="button"
                          role="radio"
                          className="choice tpl-choice"
                          aria-checked={!!s.template && 'shared' in s.template && s.template.shared === x.id}
                          onClick={() => set({ template: { shared: x.id, title: x.title, team: x.team } })}
                        >
                          {x.layout.length > 0 && <Wireframe blocks={x.layout} />}
                          <strong>{x.title}</strong>
                          {x.description && <span className="small">{x.description}</span>}
                          <span className="muted small">{t('wizard.template.from', { team: x.team })}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <div className="stack">
                  <h3 className="subhead">{t('wizard.template.starters')}</h3>
                  <div className="choice-grid" role="radiogroup" aria-label={t('wizard.template.starters')}>
                    {(options?.starters ?? []).map((k) => (
                      <button
                        key={k}
                        type="button"
                        role="radio"
                        className="choice tpl-choice"
                        aria-checked={!!s.template && 'starter' in s.template && s.template.starter === k}
                        onClick={() => {
                          const format = STARTER_FORMATS[k];
                          set({ template: { starter: k }, ...(format ? { look: { ...s.look, format } } : {}) });
                        }}
                      >
                        {STARTER_LAYOUTS[k] && <Wireframe blocks={STARTER_LAYOUTS[k]} />}
                        <strong>{t(`wizard.starter.${k}` as MessageKey)}</strong>
                        <span className="muted small">{t(`wizard.starter.${k}.hint` as MessageKey)}</span>
                      </button>
                    ))}
                  </div>
                </div>
                {others.length > 0 && (
                  <details className="tpl-others" open={Boolean(s.template && 'dashboard' in s.template && others.some((d) => 'dashboard' in s.template! && d.name === s.template.dashboard))}>
                    <summary>{t('wizard.template.others', { n: others.length })}</summary>
                    <div className="choice-grid" role="radiogroup" aria-label={t('wizard.template.team')}>
                      {others.map((d) => (
                        <button
                          key={d.name}
                          type="button"
                          role="radio"
                          className="choice compact"
                          aria-checked={!!s.template && 'dashboard' in s.template && s.template.dashboard === d.name}
                          onClick={() => set({ template: { dashboard: d.name, title: d.title } })}
                        >
                          <strong>{d.title}</strong>
                          <span className="muted small">{d.area && d.visibility !== 'area' ? d.area.name : audienceLabel(d)}</span>
                        </button>
                      ))}
                    </div>
                  </details>
                )}
                <label className="field">
                  <span>{t('wizard.note.label')}</span>
                  <textarea rows={2} maxLength={4000} value={s.text} placeholder={t('wizard.template.notePlaceholder')} onChange={(e) => set({ text: e.target.value })} />
                </label>
              </>
            )}

            {s.start === 'explore' && (
              <>
                <p className="muted">{t('wizard.explore.hint', { datasets: options?.datasets ?? 0, certified: options?.certified ?? 0 })}</p>
                {(options?.connections.length ?? 0) > 1 && <ConnectionSelect options={options!} value={s.connection} onChange={(c) => set({ connection: c, proposals: null, chosen: null })} />}
                {s.proposals && <ProposalList proposals={s.proposals} chosen={s.chosen} onChoose={(i) => set({ chosen: i })} />}
                {running && <Progress live={live} label={t('wizard.exploring')} />}
                {!running && <LiveOutcome live={live} />}
                <div className="row">
                  <button type="button" className="btn" onClick={() => void explore()} disabled={running || overLimit}>
                    {s.proposals ? t('wizard.explore.again') : t('wizard.explore.go')}
                  </button>
                  {running && (
                    <button type="button" className="btn btn-ghost" onClick={() => abort.current?.abort()}>
                      {t('chat.stop')}
                    </button>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="row end wizard-foot">
            <button type="button" className="btn btn-primary" disabled={!startReady || running} onClick={goData}>
              {t('wizard.next.data')}
            </button>
          </div>
        </div>
      )}

      {s.step === 'data' && (
        <div className="wizard-body">
          <h2 className="wizard-question" ref={heading} tabIndex={-1}>
            {t('wizard.data.question')}
          </h2>
          <div className="panel">
            {options && options.connections.length === 0 && (
              <Notice tone="warn" live={false}>
                <p>{t('wizard.data.noConnection')}</p>
              </Notice>
            )}
            {options && options.connections.length === 1 && (
              <p className="muted">{t('wizard.data.oneConnection', { name: options.connections[0]!.name, kind: options.connections[0]!.kind })}</p>
            )}
            {options && options.connections.length > 1 && (
              <ConnectionSelect options={options} value={s.connection} onChange={(c) => set({ connection: c })} disabled={running} />
            )}
            {options && !options.can_save_datasets && <p className="muted small">{t('wizard.data.viewer')}</p>}
            {options?.can_save_datasets && !running && (
              <ImportStep
                onImported={async (connection) => {
                  const o = await chat.createOptions();
                  setOptions(o);
                  set({ connection, plan: null });
                }}
              />
            )}
            {!planCurrent && !running && (
              <div className="row">
                {s.plan && <span className="muted small">{t('wizard.data.planStale')}</span>}
                <button type="button" className="btn btn-primary" onClick={() => void plan()} disabled={overLimit || !options?.connections.length}>
                  {t('wizard.data.plan')}
                </button>
              </div>
            )}
          </div>

          {running && <Progress live={live} label={s.plan ? t('wizard.replanning') : t('wizard.planning')} onStop={() => abort.current?.abort()} />}
          {!running && <LiveOutcome live={live} />}

          {s.plan && planCurrent && !running && (
            <>
              <PlanCard plan={s.plan} />
              <form
                className="panel"
                onSubmit={(e: FormEvent) => {
                  e.preventDefault();
                  if (correction.trim()) void plan(correction.trim());
                }}
              >
                <label className="field">
                  <span>{t('wizard.correct.label')}</span>
                  <textarea rows={2} maxLength={4000} value={correction} placeholder={t('wizard.correct.placeholder')} onChange={(e) => setCorrection(e.target.value)} />
                </label>
                <div className="row">
                  <button type="submit" className="btn" disabled={!correction.trim() || overLimit}>
                    {t('wizard.correct.send')}
                  </button>
                </div>
              </form>
            </>
          )}

          <div className="row spread wizard-foot">
            <button type="button" className="btn btn-ghost" onClick={() => set({ step: 'start' })} disabled={running}>
              {t('wizard.back')}
            </button>
            <button type="button" className="btn btn-primary" disabled={!planCurrent || running} onClick={() => set({ step: 'look' })}>
              {t('wizard.next.look')}
            </button>
          </div>
        </div>
      )}

      {s.step === 'look' && (
        <div className="wizard-body">
          <h2 className="wizard-question" ref={heading} tabIndex={-1}>
            {t('wizard.look.question')}
          </h2>
          <div className="panel">
            <LookPicker look={s.look} onChange={(look) => set({ look })} theme={theme} designs={designChoices} />
          </div>
          <div className="row spread wizard-foot">
            <button type="button" className="btn btn-ghost" onClick={() => set({ step: 'data' })}>
              {t('wizard.back')}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void build()} disabled={overLimit || running}>
              {t('wizard.create')}
            </button>
          </div>
        </div>
      )}

      {s.step === 'draft' && (
        <div className="wizard-body">
          <h2 className="wizard-question" ref={heading} tabIndex={-1}>
            {t('wizard.draft.title')}
          </h2>
          {running && <Progress live={live} label={t('wizard.building')} onStop={() => abort.current?.abort()} />}
          {!running && (
            <div className="panel">
              <LiveOutcome live={live} />
              {!live.error && !live.text && !live.notices.length && <p className="muted">{t('wizard.draft.none')}</p>}
              <div className="row">
                <button type="button" className="btn btn-primary" onClick={() => void build()} disabled={overLimit || running}>
                  {t('wizard.draft.retry')}
                </button>
                <button type="button" className="btn" onClick={() => set({ step: 'look' })}>
                  {t('wizard.back')}
                </button>
                {s.conv && (
                  <Link href={`/assistant?chat=${encodeURIComponent(s.conv)}`} className="btn btn-ghost">
                    {t('wizard.draft.continue')}
                  </Link>
                )}
              </div>
            </div>
          )}
        </div>
      )}

          {usage?.enabled && <p className="muted small">{t('chat.usage', { used: formatUsd(usage.used_usd), limit: formatUsd(usage.limit_usd) })}</p>}
        </div>
      </div>
    </section>
  );
}

/** Importing a file from the data step: the plan then reads it like any other table. */
function ImportStep({ onImported }: { onImported: (connection: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  if (!open) {
    return (
      <div className="row">
        <button type="button" className="btn btn-small" onClick={() => setOpen(true)}>
          {t('wizard.data.importOpen')}
        </button>
        {done && <span className="muted small">{t('wizard.data.imported')}</span>}
      </div>
    );
  }
  return (
    <div className="stack files-choice">
      <FilesPanel
        compact
        onImported={async (table) => {
          await onImported(table.connection);
          setDone(true);
          setOpen(false);
        }}
      />
      <div className="row">
        <button type="button" className="btn btn-small btn-ghost" onClick={() => setOpen(false)}>
          {t('wizard.data.importClose')}
        </button>
      </div>
    </div>
  );
}

function ConnectionSelect(props: { options: CreateOptions; value: string; onChange: (name: string) => void; disabled?: boolean }) {
  return (
    <label className="field">
      <span>{t('wizard.data.connection')}</span>
      <select value={props.value} onChange={(e) => props.onChange(e.target.value)} disabled={props.disabled}>
        {props.options.connections.map((c) => (
          <option key={c.name} value={c.name}>
            {c.name} · {c.databases.join(', ')}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The assistant's steps while it works: what it reads, and a line about what it is thinking. */
function Progress({ live, label, onStop }: { live: Live; label: string; onStop?: () => void }) {
  const tab = useTab();
  return (
    <div className="panel wizard-progress" role="status" aria-live="polite">
      <div className="row spread">
        <strong className="row">
          <span className="spinner" aria-hidden="true" />
          {label}
        </strong>
        <span className="row">
          {/* The work goes on in this tab; another opens in front, and this one says when it is done. */}
          {tab && (
            <button type="button" className="btn btn-small btn-ghost" onClick={() => tab.show('/')} title={t('tabs.meanwhile.hint')}>
              <Icon icon={AppWindow} />
              {t('tabs.meanwhile')}
            </button>
          )}
          {onStop && (
            <button type="button" className="btn btn-small btn-ghost" onClick={onStop}>
              {t('chat.stop')}
            </button>
          )}
        </span>
      </div>
      {live.progress && <p className="chat-progress">{live.progress}</p>}
      {live.steps.length > 0 && (
        <ul className="wizard-tools">
          {live.steps.map((x) => (
            <li key={x.id}>
              <StepMark ok={x.ok} running={x.ok === null} />
              {toolLabel(x.name)}
              {x.ok === false && <span className="sr-only">{t('chat.tool.failed')}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** What a finished turn left to read: a question, a notice or an error. */
function LiveOutcome({ live }: { live: Live }) {
  return (
    <>
      {live.text.trim() && <p className="wizard-said">{live.text.trim()}</p>}
      {live.notices.map((n, i) => (
        <p key={i} className="chat-notice">
          <Icon icon={TriangleAlert} />
          <span>{n}</span>
        </p>
      ))}
      <ErrorText small>{live.error}</ErrorText>
    </>
  );
}
