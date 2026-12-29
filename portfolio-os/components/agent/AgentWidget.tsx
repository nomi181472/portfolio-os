'use client';

/**
 * components/agent/AgentWidget.tsx
 *
 * The chat surface, running entirely in the browser.
 *
 * There is no inference on the server. The widget fetches the same derived
 * payload `/api/agent/knowledge` serves, rehydrates it, and runs the same pure
 * modules the tests run — so the answers here are the answers `tests/` asserts
 * on, and `tests/agent-wire.test.ts` checks that the two paths agree.
 *
 * The knowledge payload is fetched the first time the widget is opened, never
 * before, for the same reason `CommandMenu` does it: it is 38.5 kB gzipped and
 * only matters to someone who has already decided to ask. The Shell latches the
 * mount, so the second open costs nothing and the payload is fetched once.
 *
 * It is the *full* payload, not `?corpus=none`. Lean is 16.5 kB, but it drops
 * every record's `text`, and without text the local retriever has nothing to
 * match against — `canRetrieveLocally` returns false and questions stop being
 * answerable at all. Half the payload that cannot answer is not worth having.
 *
 * The career span is computed server-side when the payload is built, so a
 * duration question reflects the moment of the fetch rather than the visitor's
 * clock. That is deliberate: the answer is then identical on both paths, which
 * `tests/agent-wire.test.ts` asserts.
 *
 * **No model yet.** Every answer below is composed by `composeAnswer` from
 * evidence states and counts. That is the whole point of doing it this way round:
 * the widget is useful before the model exists, and adding one later adds
 * phrasing and nothing else.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import ReactMarkdown from 'react-markdown';

import {
  buildEngineFromKnowledge,
  buildConversationalEngineFromKnowledge,
  type AgentAnswer,
  type CardPlan,
  type ConversationLayer,
  type Engine,
} from '@/lib/agent/engine';
import { normaliseQuestion } from '@/lib/agent/normalize';
import type { AliasTable } from '@/lib/agent/aliases';
import type { MatchResult, RequirementScore } from '@/lib/agent/scoring';
import { navigationRegistryFromTargets } from '@/lib/agent/navigation';
import { rehydrateKnowledge } from '@/lib/agent/wire';
import {
  coldLoadSummary,
  deleteCachedModel,
  describeBrain,
  detectBackend,
  isCached,
  loadModel,
  type BrainState,
  type LoadedModel,
} from '@/lib/agent/models/brain';
import {
  createConversation,
  estimateTokens,
  MAX_CONTEXT_TOKENS,
  MAX_INPUT_QUESTION_TOKENS,
  type Conversation,
} from '@/lib/agent/models/conversation';
import { createWorkerConversation } from '@/lib/agent/workers/worker-client';
import { coldBytes, formatMb, modelForRole, type ModelBackend, type ModelRole } from '@/lib/agent/registry';
import { checkAllModelCachesHelper } from '@/components/agent/parts/modelHelpers';
import { streamTurnAnswer } from '@/components/agent/parts/streaming';
import { DirectChatPanel } from '@/components/p2p/DirectChatPanel';
import { BotIcon } from '@/components/agent/parts/BotIcon';
import { useAppearance } from '@/components/theme/AppearanceProvider';


export type ModelChoiceId = ModelRole | 'none';

export interface ModelListItem {
  id: string;
  role: ModelChoiceId;
  name: string;
  badge: string;
  size: string;
  url?: string;
  description: string;
}

// Calculated model sizes for UI display
const AVAILABLE_MODELS: ModelListItem[] = [
  {
    id: 'Xenova/all-MiniLM-L6-v2',
    role: 'embedding',
    name: 'Semantic Search (all-MiniLM-L6-v2)',
    badge: 'Vector Search',
    size: formatMb(modelForRole('embedding').artifact.bytes),
    url: modelForRole('embedding').artifact.url,
    description: 'All-MiniLM-L6-v2 lightweight local embedding model (~23 MB, 384 dimensions). Runs 100% locally in browser via ONNX Runtime for semantic similarity matching.',
  },
  {
    id: 'onnx-community/Qwen2.5-0.5B-Instruct',
    role: 'conversation',
    name: 'Qwen2.5 0.5B Instruct (Vector + LLM)',
    badge: 'Vector + LLM',
    size: formatMb(modelForRole('conversation').artifact.bytes),
    url: modelForRole('conversation').artifact.url,
    description: 'Local conversational AI (Qwen2.5 0.5B Instruct) for natural language responses. Uses vector search for retrieval, then generates grounded answers. Runs 100% locally in browser via ONNX Runtime.',
  },
  {
    id: 'onnx-community/SmolLM2-360M-Instruct-ONNX',
    role: 'smollm',
    name: 'SmolLM2 360M Instruct (Ultra-light)',
    badge: 'Vector + LLM (360M)',
    size: formatMb(modelForRole('smollm').artifact.bytes),
    url: modelForRole('smollm').artifact.url,
    description: 'SmolLM2 360M Instruct ultra-compact conversational model (~363 MB int8). High-speed client-side inference powered by ONNX Runtime.',
  },
  {
    id: 'SmolLM2-360M-Portfolio-ONNX',
    role: 'smollm2_portfolio_custom',
    name: 'SmolLM2 360M Portfolio Custom (Fine-tuned)',
    badge: 'Fine-tuned LLM (360M)',
    size: formatMb(modelForRole('smollm2_portfolio_custom').artifact.bytes),
    url: modelForRole('smollm2_portfolio_custom').artifact.url,
    description: 'Fine-tuned version of smollm2_portfolio (~364 MB int8). Custom-trained specifically on verified portfolio facts, achievements, and systems architecture with evidence grounding.',
  },
  {
    id: 'none',
    role: 'none',
    name: 'Direct Search Engine (Keyword Only)',
    badge: 'Keyword Search',
    size: '0 MB',
    description: 'Deterministic keyword search using lexical BM25 indexing. No neural models downloaded. Fast, lightweight, works offline.',
  },
];
import {
  corpusHash,
  createE5Embedder,
  emptyVectorStore,
  E5_DIMENSIONS,
  modelIdForRole,
  type E5Embedder,
  type EmbedderState,
  type FeatureExtractionPipeline,
} from '@/lib/agent/models/embeddings';
import { getVectorPersistenceRepository } from '@/lib/repositories/container';
import type { KnowledgePayload, PortfolioKnowledge } from '@/lib/agent/types';
import styles from './AgentWidget.module.css';

type EngineState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; engine: Engine }
  | { status: 'failed' };

/** Model choices that answer with a local LLM (everything they show is model-written). */
const LLM_CHOICES: ReadonlySet<string> = new Set(['conversation', 'fluent', 'smollm', 'smollm2_portfolio_custom']);

interface Turn {
  id: number;
  question: string;
  answer: AgentAnswer | null;
  modelName?: string;
  pendingMessage?: string;
  /** The model's own opening message (shown without a visitor bubble). */
  welcome?: boolean;
}

/**
 * The optional model's state, as this component needs it.
 *
 * Distinct from `BrainState`, which describes only the *download*. Indexing is a
 * second phase with its own progress, and folding it into one union would mean either
 * a progress bar that reports bytes while it is really reporting chunks, or a
 * `status` with a `phase` field and two meanings at once.
 */
type SemanticState =
  | { status: 'unavailable' }
  | { status: 'indexing'; done: number; total: number }
  | { status: 'ready'; chunks: number }
  | { status: 'failed'; message: string };

/**
 * The conversational model, tracked apart from the embedder.
 *
 * `ready` carries the timings the panel shows. Both are measured, never estimated:
 * `loadMs` from the loader and `inferenceMs` around the last generation call. A
 * figure that was not measured would be worse than no figure, because a reader would
 * take it as a performance claim.
 */
type ChatState =
  | { status: 'idle' }
  /**
   * `downloading` carries the loader's own byte counts rather than a boolean, so this
   * 512 MB download can report progress like the 118 MB one does. A `loading` state
   * with no counts would mean an indeterminate bar on the largest download the widget
   * offers, which is exactly where a reader most wants to know it is still moving.
   */
  | { status: 'loading'; bytesLoaded?: number; bytesTotal?: number; backend?: ModelBackend }
  | { status: 'ready'; backend: 'webgpu' | 'wasm'; loadMs: number; fromCache: boolean }
  | { status: 'failed'; message: string };

/**
 * What to say when answering itself fails.
 *
 * `empty` is set because that is the flag the UI reads to suppress evidence
 * furniture: there is nothing to substantiate, so nothing is presented. The text
 * says what happened rather than blaming the visitor's question, and no partial
 * answer is offered — a failed lookup and an honest absence must not look alike.
 */
function failureAnswer(question: string, aliases: AliasTable, error?: unknown): AgentAnswer {
  const errorMsg = error instanceof Error ? error.message : typeof error === 'string' ? error : null;
  return {
    question,
    intent: 'general',
    routing: { intent: 'general', confidence: 0, signals: [], uncertain: true },
    normalised: normaliseQuestion(question, aliases),
    text: errorMsg
      ? `Something went wrong while processing your request:\n\n${errorMsg}`
      : 'Something went wrong reading the portfolio. Nothing has been guessed in its place.',
    cards: [],
    navigation: [],
    empty: true,
    caveats: errorMsg ? [`Error details: ${errorMsg}`] : [],
  };
}

/** Offered before the visitor types, and the only prompts shown. */
const SUGGESTIONS = [
  'Do you have experience with Kubernetes?',
  'Are you open to work?',
  'What did you build at Ktrade?',
] as const;

/**
 * Download progress as a whole percent, clamped.
 *
 * Clamped because `progress_callback` reports per-file totals that can briefly
 * exceed the declared artefact size — a container adding up several files against
 * one file's expected length — and `role="progressbar"` with an `aria-valuenow`
 * above its own maximum is a lie to a screen reader even though the bar renders.
 */
function progressPercent(state: Extract<BrainState, { status: 'downloading' }>): number {
  if (state.bytesTotal <= 0) return 0;
  const raw = Math.round((state.bytesLoaded / state.bytesTotal) * 100);
  return Math.max(0, Math.min(100, raw));
}

/** Decimal MB with one fraction digit, so a stalled download is visible as such. */
function formatBytes(bytes: number): string {
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} kB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/**
 * A measured duration, one decimal place.
 *
 * Only ever called with a number that came from `Date.now()` around real work. There
 * is no fallback figure: an unmeasured duration is shown as nothing rather than as a
 * round number a reader would take for a benchmark.
 */
function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

interface AgentWidgetProps {
  open: boolean;
  /** Opens the panel. Separate from `open` so the Shell can latch the chunk. */
  onOpen: () => void;
  onClose: () => void;
}

export function AgentWidget({ open, onOpen, onClose }: AgentWidgetProps) {
  const { appearance } = useAppearance();
  const [activeMode, setActiveMode] = useState<'assistant' | 'direct'>('assistant');
  const [state, setState] = useState<EngineState>({ status: 'idle' });
  const [draft, setDraft] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  /**
   * Where each turn's cards lead, from the reader's current route.
   *
   * Keyed by turn id rather than stored on the turn, because the answer is a record of
   * what was asked while the destinations depend on where the reader is standing now.
   * A reader who follows a link and comes back should find the links pointing at the
   * records rather than still saying "already on this page".
   */
  const [cardPlans, setCardPlans] = useState<Map<number, Map<string, CardPlan>>>(new Map());
  const [busy, setBusy] = useState(false);
  const [brain, setBrain] = useState<BrainState>({ status: 'idle' });
  const [backend, setBackend] = useState<ModelBackend | null>(null);
  /**
   * The conversational model, offered separately from the embedder.
   *
   * Its own state because it is a second, much larger download and a separate
   * decision: 512 MB against 118 MB for the embedder. Bundling them into one button
   * would mean asking for the cheap one costs the expensive one, and asking for the
   * expensive one is not what most readers came for.
   */
  const [chat, setChat] = useState<ChatState>({ status: 'idle' });
  /**
   * Held in a ref, not state.
   *
   * The embedder is a large mutable object, and putting it in state would mean every
   * indexing progress tick re-renders the whole conversation. `ask` reads the ref at
   * call time, so nothing needs to re-render when it becomes available.
   */
  const embedderRef = useRef<E5Embedder | null>(null);
  /**
   * The conversational model, in a ref for the same reason as the embedder: it is a
   * large mutable object, and progress ticks must not re-render the conversation.
   */
  const conversationRef = useRef<Conversation | null>(null);
  /** Real generation time for the last question, or null when no model ran. */
  const [inferenceMs, setInferenceMs] = useState<number | null>(null);
  const [semantic, setSemantic] = useState<SemanticState>({ status: 'unavailable' });
  const [selectedModelChoice, setSelectedModelChoice] = useState<ModelChoiceId>('none');
  const [webgpuFallbackNotice, setWebgpuFallbackNotice] = useState<string | null>(null);
  const [cachedModels, setCachedModels] = useState<Record<ModelChoiceId, boolean>>({
    embedding: false,
    conversation: false,
    fluent: false,
    smollm: false,
    smollm2_portfolio_custom: false,
    none: true,
  });
  const [isModelPickerOpen, setIsModelPickerOpen] = useState(false);
  const [pendingDownloadModel, setPendingDownloadModel] = useState<ModelListItem | null>(null);
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const knowledgeRef = useRef<PortfolioKnowledge | null>(null);
  const standardEngineRef = useRef<Engine | null>(null);
  const conversationalEngineRef = useRef<Engine | null>(null);

  /**
   * The records to embed, as key and text only.
   *
   * Reduced to the two fields the embedder reads. Passing whole `KnowledgeRecord`s
   * would mean the corpus hash covered fields the model never sees, so an unrelated
   * change to a record's dates would invalidate 125 cached vectors for no reason.
   */
  const knowledgeRecords = useCallback(
    () => (knowledgeRef.current?.records ?? []).map((record) => ({ key: record.key, text: record.text })),
    [],
  );
  const nextId = useRef(0);
  const started = useRef(false);
  /**
   * Monotonic id of the current chat-load attempt.
   *
   * A ref and not a local variable because the guard has to survive across invocations.
   * A `let current = true` inside `startChat` is only ever set false by *its own*
   * cleanup, so a reader who clicks "Try again" while the first attempt is still
   * unwinding leaves both attempts with `current === true` — and the slower one wins the
   * bar, the panel's state, and `conversationRef` at the end. That is not a cosmetic
   * race: the two loads resolve to different pipelines, so the panel can end up
   * reporting the timings of a load whose pipeline it discarded.
   */
  const chatAttempt = useRef(0);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  /** The launcher, as the focus-restore target. */
  const launcherRef = useRef<HTMLButtonElement>(null);

  // Fetched on first open, and only then.
  //
  // The guard is a ref, not the status, and that matters. Listing `state.status`
  // as a dependency would re-run this effect the moment `setState({loading})`
  // below lands, whose cleanup would mark the in-flight fetch cancelled and the
  // panel would sit on "Reading the portfolio…" forever. The ref is the only
  // thing that decides whether to start.
  useEffect(() => {
    if (!open || started.current) return;
    started.current = true;
    setState({ status: 'loading' });

    fetch('/api/agent/knowledge', { headers: { accept: 'application/json' } })
      .then((response) =>
        response.ok
          ? (response.json() as Promise<KnowledgePayload>)
          : Promise.reject(new Error(String(response.status))),
      )
      .then((payload) => {
        const knowledge = rehydrateKnowledge(payload);
        // Kept in a ref as well as in `state` because indexing needs the record text
        // without depending on a re-render, and the callback that starts the download
        // must not close over the whole engine.
        knowledgeRef.current = knowledge;
        const nav = navigationRegistryFromTargets(knowledge.navigation);
        const standardEngine = buildEngineFromKnowledge(knowledge, { navigation: nav });
        const conversationalEngine = buildConversationalEngineFromKnowledge(knowledge, { navigation: nav });
        standardEngineRef.current = standardEngine;
        conversationalEngineRef.current = conversationalEngine;

        const savedChoice = (localStorage.getItem('portfolio-agent-selected-model') as ModelChoiceId | null) ?? 'none';
        const isLocalLLM = savedChoice === 'conversation' || savedChoice === 'fluent' || savedChoice === 'smollm' || savedChoice === 'smollm2_portfolio_custom';
        setState({
          status: 'ready',
          engine: isLocalLLM ? conversationalEngine : standardEngine,
        });
      })
      .catch(() => setState({ status: 'failed' }));
    // No cleanup, deliberately: the payload is wanted from here on, so a close
    // mid-fetch should not throw the work away. State set after unmount is inert.
  }, [open]);

  // Switch engine when user selects between local LLM and direct/embedding models
  useEffect(() => {
    if (state.status !== 'ready') return;
    const isLocalLLM = selectedModelChoice === 'conversation' || selectedModelChoice === 'fluent' || selectedModelChoice === 'smollm' || selectedModelChoice === 'smollm2_portfolio_custom';
    const targetEngine = isLocalLLM ? conversationalEngineRef.current : standardEngineRef.current;
    if (targetEngine && state.engine !== targetEngine) {
      setState((prev) => (prev.status === 'ready' ? { ...prev, engine: targetEngine } : prev));
    }
  }, [selectedModelChoice, state]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open, state.status]);

  // Which backend this browser will actually use, asked once on first open.
  //
  // Needed before the invitation can quote a download figure: the two backends are
  // close enough in total (688 MB WebGPU against 630 MB WASM — `PLAN.md` §1) that
  // quoting the wrong one would misstate the cost by 58 MB. Detection only, no
  // load: the reader has to ask for the download first.
  //
  // No cleanup, and `backend` is deliberately kept out of the dependency array.
  // Returning one would tear down the detection on the very re-render that
  // `setBackend` causes — the exact shape `tests/client-effects.test.ts` exists to
  // catch, and the shape that left the search box on "Loading the index…" forever.
  // The guard is a ref instead, so the effect runs once and a late result on a
  // closed panel is simply state nobody reads.
  const detectedBackend = useRef(false);
  useEffect(() => {
    if (!open || detectedBackend.current) return;
    detectedBackend.current = true;
    void detectBackend(modelForRole('embedding').devices).then((result) => {
      setBackend(result.backend);
      if (result.fellBack || result.backend === 'wasm') {
        setWebgpuFallbackNotice(
          'Your browser or hardware does not support WebGPU (or hardware acceleration is disabled). Falling back to WASM for local neural processing.',
        );
      }
    });
  }, [open]);

  const checkAllModelCaches = useCallback(async () => {
    const newMap = await checkAllModelCachesHelper();
    setCachedModels(newMap);
    return newMap;
  }, []);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [turns]);

  const userHasConversationRef = useRef(false);
  userHasConversationRef.current = turns.some((t) => t.question.trim().length > 0);

  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      const hasActiveModel = Boolean(embedderRef.current || conversationRef.current);
      if (hasActiveModel || userHasConversationRef.current) {
        e.preventDefault();
        const confirmationMessage = hasActiveModel
          ? 'Reloading will remove the loaded model. Are you sure you want to remove it?'
          : 'You have an active conversation. Are you sure you want to leave?';
        e.returnValue = confirmationMessage;
        return confirmationMessage;
      }
    };

    const handlePageHide = () => {
      if (embedderRef.current) {
        void embedderRef.current.dispose();
        embedderRef.current = null;
      }
      if (conversationRef.current) {
        void conversationRef.current.dispose();
        conversationRef.current = null;
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('pagehide', handlePageHide);
    const cleanup = () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('pagehide', handlePageHide);
    };
    return cleanup;
  }, []);

  /**
   * Focus, on open and after close.
   *
   * On open, into the composer — the one control a reader came here to use. On close,
   * back to the launcher, so keyboard and screen-reader users are not dropped at the
   * top of the document. Both are two separate concerns sharing one effect, so it is
   * written as two guarded branches rather than one that assumes the panel exists.
   *
   * No cleanup function, and `open` is not set anywhere here. Returning one that
   * touched state listed in this effect's own dependencies is the bug shape
   * `tests/client-effects.test.ts` exists to catch.
   */
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) {
      inputRef.current?.focus();
    } else if (!open && wasOpen.current) {
      /*
       * Focus returns to the launcher.
       *
       * Not to wherever the reader was before opening, which is usually a project link
       * they had finished reading — restoring there would scroll them away from a
       * panel they had just deliberately dismissed. The launcher is the control that
       * owns this panel: it is what reopens it, and it is what vanished.
       *
       * Guarded by `wasOpen` because this effect also runs on first mount, where
       * `open` is false and there is nothing to restore focus *from*. Without the
       * guard, opening the page would pull focus to the launcher out of nowhere.
       */
      launcherRef.current?.focus();
    }
    wasOpen.current = open;
  }, [open]);

  /*
   * The reader's route, which decides where each card leads.
   *
   * `usePathname` rather than `window.location`, so the value is a React one: a route
   * change re-renders and this recomputes. Reading `window` would need a subscription
   * and a manual state update, and would miss the back button.
   *
   * Stripped to the pathname because a query or hash is not a different page, and
   * `/products/verseye#top` must still be recognised as being on `/products/verseye`.
   */
  const pathname = usePathname();
  useEffect(() => {
    if (state.status !== 'ready') return;
    // Read the latest engine from a ref so this effect depends only on the route. With
    // `state` in the dependency list the effect would re-run on every turn, which is
    // harmless but wrong — and adding a dependency to silence a lint rule is how the
    // effect-teardown bugs in this component started.
    const engine = state.engine;
    setCardPlans((current) => {
      const next = new Map<number, Map<string, CardPlan>>();
      for (const turn of turns) {
        if (!turn.answer) continue;
        next.set(
          turn.id,
          new Map(engine.plan(turn.answer, pathname).map((plan) => [plan.key, plan])),
        );
      }
      return next.size === current.size ? current : next;
    });
  }, [pathname, state.status, turns]);

  const [isEnlarged, setIsEnlarged] = useState(false);

  /**
   * Close, release the models, and start over.
   *
   * Memory is the reason this is not just `onClose`. A half-gigabyte of weights plus
   * 125 cached vectors is a real cost on a laptop, and a reader who asked one question
   * and closed the panel should not be left holding it. So closing the panel while a
   * model is loaded disposes both and clears the conversation.
   *
   * What is deliberately *not* discarded is the browser's cached copy of the weights.
   * Re-indexing takes tens of seconds, and re-downloading takes minutes, so the next
   * open offers the model again and `brain.ts` finds it in the Cache API. Disposing a
   * session and clearing the download cache are different acts, and only the first
   * one is this function's business.
   */
  const closeAndRelease = useCallback(() => {
    const conversation = conversationRef.current;
    const embedder = embedderRef.current;
    conversationRef.current = null;
    embedderRef.current = null;

    // Claims the chat slot, so a load that is still unwinding cannot write into a panel
    // the reader has just closed. Without this, closing mid-download would leave the
    // button reading "ready" — and reopening would find a model nobody asked for and
    // no memory, because `conversationRef` was cleared on the way out.
    chatAttempt.current += 1;

    // Memory actually cleared, which the comment above used to claim and the code did
    // not do: the visible turns, the engine's own memory, and the unsent draft. Both
    // histories are dropped together, because the engine's bound feeds the model's
    // prompt and leaving it behind would mean a reopened panel silently conditioning
    // its answers on a conversation the reader can no longer see.
    welcomedForRef.current = null;
    setTurns([]);
    // Narrowed rather than assumed: `state` is a union, and an engine only exists
    // once the knowledge file has loaded. There is no history to clear before that,
    // because nothing has been answered yet.
    standardEngineRef.current?.clearHistory();
    conversationalEngineRef.current?.clearHistory();
    if (state.status === 'ready') state.engine.clearHistory();
    setDraft('');
    setInferenceMs(null);
    setChat({ status: 'idle' });
    setSemantic({ status: 'unavailable' });
    setIsEnlarged(false);

    // Both pipelines are disposed, not just dereferenced. Nulling the ref releases the
    // only reference this component holds, which lets a pipeline be collected — but a
    // 118 MB or 483 MB ONNX session is exactly the case where waiting for the garbage
    // collector is not good enough on a laptop.
    if (conversation) void conversation.dispose();
    if (embedder) void embedder.dispose();

    onClose();
  }, [onClose]);

  const ask = useCallback(
    async (question: string, askOptions?: { welcome?: boolean }) => {
      const trimmed = question.trim();
      if (!trimmed || state.status !== 'ready' || busy) return;

      const inputTokens = estimateTokens(trimmed);
      if (inputTokens > MAX_INPUT_QUESTION_TOKENS) {
        const id = nextId.current++;
        setDraft('');
        const normalised = normaliseQuestion(trimmed, state.engine.aliases);
        setTurns((current) => [
          ...current,
          {
            id,
            question: trimmed,
            answer: {
              question: trimmed,
              intent: 'general',
              routing: { intent: 'general', confidence: 0, signals: [], uncertain: true },
              normalised,
              text: `Input size limit reached (${inputTokens} tokens, maximum allowed is ${MAX_INPUT_QUESTION_TOKENS} tokens). Please shorten your input or refresh the chat session to reset the context window.`,
              cards: [],
              navigation: [],
              empty: true,
              caveats: ['Prompt exceeds maximum input token capacity.'],
            },
            modelName: 'System Guard',
          },
        ]);
        return;
      }

      // If the selected model failed / is unsupported, prevent inference and inform user.
      if (selectedModelChoice === 'embedding' && semantic.status === 'failed') {
        const id = nextId.current++;
        setDraft('');
        const normalised = normaliseQuestion(trimmed, state.engine.aliases);
        setTurns((current) => [
          ...current,
          {
            id,
            question: trimmed,
            answer: {
              question: trimmed,
              intent: 'general',
              routing: { intent: 'general', confidence: 0, signals: [], uncertain: true },
              normalised,
              text: 'Model is not supported on your device or browser. Please try a supported browser or device.',
              cards: [],
              navigation: [],
              empty: true,
              caveats: ['Model execution failed or backend is unsupported.'],
            },
            modelName: 'System Notice',
          },
        ]);
        return;
      }

      if ((selectedModelChoice === 'conversation' || selectedModelChoice === 'fluent' || selectedModelChoice === 'smollm' || selectedModelChoice === 'smollm2_portfolio_custom') && chat.status === 'failed') {
        const id = nextId.current++;
        setDraft('');
        const normalised = normaliseQuestion(trimmed, state.engine.aliases);
        setTurns((current) => [
          ...current,
          {
            id,
            question: trimmed,
            answer: {
              question: trimmed,
              intent: 'general',
              routing: { intent: 'general', confidence: 0, signals: [], uncertain: true },
              normalised,
              text: 'Model is not supported on your device or browser. Please try a supported browser or device.',
              cards: [],
              navigation: [],
              empty: true,
              caveats: ['Model execution failed or backend is unsupported.'],
            },
            modelName: 'System Notice',
          },
        ]);
        return;
      }

      // If user selected a neural model and it is currently downloading or preparing,
      // NEVER use fallback. Inform user to be patient while model finishes preparing.
      if (selectedModelChoice === 'embedding' && semantic.status !== 'ready') {
        const id = nextId.current++;
        setDraft('');
        const normalised = normaliseQuestion(trimmed, state.engine.aliases);
        setTurns((current) => [
          ...current,
          {
            id,
            question: trimmed,
            answer: {
              question: trimmed,
              intent: 'general',
              routing: { intent: 'general', confidence: 0, signals: [], uncertain: true },
              normalised,
              text: 'Please be patient — the embedding model is currently being loaded and indexed into vector memory. Your question will be answered once it is ready.',
              cards: [],
              navigation: [],
              empty: true,
              caveats: ['Model is preparing. Fallback is disabled by policy.'],
            },
            modelName: 'Neural Loader',
          },
        ]);
        return;
      }

      if ((selectedModelChoice === 'conversation' || selectedModelChoice === 'fluent' || selectedModelChoice === 'smollm' || selectedModelChoice === 'smollm2_portfolio_custom') && chat.status !== 'ready') {
        const id = nextId.current++;
        setDraft('');
        const normalised = normaliseQuestion(trimmed, state.engine.aliases);
        const preparingText =
          selectedModelChoice === 'smollm2_portfolio_custom'
            ? 'Please be patient — SmolLM2 360M Custom (fine-tuned version of smollm2_portfolio) is currently loading into your browser. Once prepared, it will converse naturally without falling back.'
            : 'Please be patient — the local conversational model is currently loading into your browser. Once prepared, it will converse naturally without falling back.';
        setTurns((current) => [
          ...current,
          {
            id,
            question: trimmed,
            answer: {
              question: trimmed,
              intent: 'general',
              routing: { intent: 'general', confidence: 0, signals: [], uncertain: true },
              normalised,
              text: preparingText,
              cards: [],
              navigation: [],
              empty: true,
              caveats: ['Conversational model is preparing. Fallback is disabled by policy.'],
            },
            modelName: 'Neural Loader',
          },
        ]);
        return;
      }

      const id = nextId.current++;
      if (!askOptions?.welcome) setDraft('');
      setBusy(true);

      // LLM answers show a plain typing indicator: no canned status sentence in the assistant's voice.
      const pendingMessage =
        selectedModelChoice === 'embedding'
          ? 'Computing embeddings & ranking vectors…'
          : LLM_CHOICES.has(selectedModelChoice)
            ? '…'
            : 'Searching portfolio records…';

      // The question renders immediately, so the log never appears to stall.
      setTurns((current) => [...current, { id, question: trimmed, answer: null, pendingMessage, ...(askOptions?.welcome ? { welcome: true } : {}) }]);

      // Allow the UI thread to paint the pending state and not freeze the window
      await new Promise((resolve) => setTimeout(resolve, 30));

      try {
        // Mode-specific execution:
        // 1. Without model ('none'): Pass no embedder and no conversation (pure SQLite / FTS / deterministic retrieval).
        // 2. Embedding ('embedding'): Pass embedder only (vector search, semantic ranking, no LLM prose synthesis).
        // 3. Conversational ('conversation' / 'fluent' / 'smollm' / 'smollm2_portfolio_custom'): Pass both embedder (for vector search) and conversation (for local LLM natural speech).
        const isLocalLLM = selectedModelChoice === 'conversation' || selectedModelChoice === 'fluent' || selectedModelChoice === 'smollm' || selectedModelChoice === 'smollm2_portfolio_custom';
        const activeEngine = isLocalLLM
          ? (conversationalEngineRef.current ?? state.engine)
          : (standardEngineRef.current ?? state.engine);

        const activeEmbedder = selectedModelChoice === 'none' ? null : embedderRef.current;
        const activeConversation = isLocalLLM ? conversationRef.current : null;

        const answeringModelName =
          activeConversation && chat.status === 'ready'
            ? AVAILABLE_MODELS.find((m) => m.role === selectedModelChoice)?.name || 'Conversational LLM'
            : activeEmbedder && semantic.status === 'ready'
              ? 'Semantic Search (all-MiniLM-L6-v2)'
              : 'Direct Search Engine';

        let accumulatedProse = '';
        let pendingFrame: number | null = null;

        const updateTurnWithProse = (prose: string) => {
          setTurns((current) =>
            current.map((turn) =>
              turn.id === id
                ? {
                    ...turn,
                    modelName: answeringModelName,
                    answer: turn.answer
                      ? { ...turn.answer, text: prose }
                      : {
                          question: trimmed,
                          intent: 'general',
                          routing: { intent: 'general', confidence: 1, signals: [], uncertain: false },
                          normalised: normaliseQuestion(trimmed, state.engine.aliases),
                          text: prose,
                          cards: [],
                          navigation: [],
                          empty: false,
                          caveats: [],
                        },
                  }
                : turn,
            ),
          );
        };

        // Live token streaming strictly for local LLM models with rAF batching
        const handleToken = isLocalLLM
          ? (token: string) => {
              accumulatedProse += token;
              if (pendingFrame === null) {
                pendingFrame = requestAnimationFrame(() => {
                  pendingFrame = null;
                  updateTurnWithProse(accumulatedProse);
                });
              }
            }
          : undefined;

        const answer = await activeEngine.answer(trimmed, {
          embedder: activeEmbedder,
          conversation: activeConversation,
          onToken: handleToken,
        });

        if (pendingFrame !== null) {
          cancelAnimationFrame(pendingFrame);
          pendingFrame = null;
        }

        // Only the generation half is timed, and only when a model ran.
        setInferenceMs(activeConversation?.lastInferenceMs() ?? null);

        if (isLocalLLM) {
          // Tokens were already streamed live; finalize the turn with resolved cards & metadata
          setTurns((current) =>
            current.map((turn) =>
              turn.id === id
                ? {
                    ...turn,
                    answer,
                    modelName: answeringModelName,
                  }
                : turn,
            ),
          );
        } else {
          // For non-LLM models, display through character stream
          await streamTurnAnswer({
            id,
            answer,
            answeringModelName,
            setTurns,
          });
        }
      } catch (err: unknown) {
        console.error('Agent ask error:', err);
        setTurns((current) =>
          current.map((turn) =>
            turn.id === id
              ? {
                  ...turn,
                  answer: failureAnswer(trimmed, state.engine.aliases, err),
                  modelName:
                    conversationRef.current && chat.status === 'ready'
                      ? 'Conversational LLM (Vector + LLM)'
                      : embedderRef.current && semantic.status === 'ready'
                        ? 'Semantic Search (all-MiniLM-L6-v2)'
                        : 'Direct SQLite/FTS5 Search',
                }
              : turn,
          ),
        );
      } finally {
        setBusy(false);
        setTimeout(() => {
          inputRef.current?.focus();
        }, 0);
      }
    },
    [state, busy, chat.status, selectedModelChoice, semantic.status],
  );

  /**
   * Start the optional model download, then index the corpus with it.
   *
   * Never automatic. The agent answers every question from the content file
   * already, so a reader who never presses this never downloads anything — that is
   * the whole design, and an eager download would break it. The failure path keeps
   * the button available rather than hiding it, because "it failed" and "it is
   * gone" are different messages.
   *
   * Two phases, reported separately. The download is bytes moving; the index is 125
   * chunks going through the model. A reader who sees one bar jump to 100% and then
   * sits through another thirty seconds with no feedback would reasonably conclude
   * the first bar was lying.
   *
   * No engine dependency: the knowledge is not needed to index it, only its record
   * text, and the embedder is keyed on a hash of that text. A panel closed mid-index
   * therefore loses the vectors but never the model.
   *
   * Only the embedder is loaded here. The conversational model is a separate 483 MB
   * and is not offered: it would reorder which verified records are shown first and
   * write nothing that is not already composed from the content file. Asking someone
   * to download half a gigabyte for that, before they have asked a single question,
   * is a bad trade.
   */
  const isDownloading =
    brain.status === 'downloading' ||
    brain.status === 'detecting' ||
    chat.status === 'loading' ||
    semantic.status === 'indexing';

  const startModel = useCallback((): Promise<boolean> => {
    if (isDownloading) return Promise.resolve(false);
    setBrain({ status: 'detecting' });
    setSemantic({ status: 'unavailable' });

    return loadModel({ onState: setBrain })
      .then(async (loaded) => {
        setSemantic({ status: 'indexing', done: 0, total: 0 });

        /*
         * Vectors survive a reload; the weights are cached separately by `brain.ts`.
         *
         * Without this, every open pays for the indexing again after already waiting
         * on the download, and indexing is the longer half of the two. The hash is the
         * corpus's own content identity, so editing the content file invalidates by
         * producing a different key rather than by anything this code has to compare.
         */
        const model = modelIdForRole('embedding');
        const vectorPersistenceRepo = getVectorPersistenceRepository();
        const embedder = await createE5Embedder(emptyVectorStore(), {
          pipeline: loaded.pipeline as FeatureExtractionPipeline,
          backend: loaded.backend,
          restore: (hash) => vectorPersistenceRepo.restoreVectors(hash, model, E5_DIMENSIONS),
          save: async (hash, vectors) => {
            await vectorPersistenceRepo.persistVectors(hash, model, loaded.backend, vectors);
          },
        });
        if (!embedder) {
          setSemantic({
            status: 'failed',
            message: 'The model downloaded but could not be used for matching.',
          });
          return false;
        }

        embedderRef.current = embedder;

        const records = knowledgeRecords();
        const report = (progress: EmbedderState): void =>
          setSemantic({ status: 'indexing', done: progress.embedded, total: progress.total });

        await embedder.indexCorpus(records, report);

        const after = embedder.state();
        if (after.error) {
          setSemantic({ status: 'failed', message: after.error });
          return false;
        }
        setSemantic({ status: 'ready', chunks: after.total });
        return true;
      })
      .catch((err: unknown) => {
        const errorMsg = err instanceof Error ? err.message : String(err);
        setSemantic((prev) =>
          prev.status === 'failed'
            ? prev
            : {
                status: 'failed',
                message:
                  brain.status === 'failed' && 'reason' in brain && 'message' in brain.reason
                    ? brain.reason.message
                    : errorMsg || 'The embedding model could not be loaded.',
              },
        );
        return false;
      });
  }, [isDownloading]);

  /**
   * Load the conversational model. Separate from `startModel` on purpose.
   *
   * The one thing this model does is say which of the records retrieval already
   * returned matter most, and the engine re-validates that against the retrieved set
   * before acting on it. So its entire contribution is ordering, which is why it is
   * not loaded alongside the embedder and not loaded at all until asked for.
   */
  // `brain.ts` already memoises loaded pipelines by role, so the timings are
  // re-read from the loader's own record rather than measured twice here.
  const startChat = useCallback((role: 'conversation' | 'fluent' | 'smollm' | 'smollm2_portfolio_custom' = 'conversation') => {
    if (isDownloading) return;
    setChat({ status: 'loading' });

    const attempt = (chatAttempt.current += 1);

    let lastFailedMessage = 'The conversational model could not be loaded.';

    // Attempt to load via dedicated Web Worker first for 100% async non-blocking execution
    createWorkerConversation({
      role,
      onState: (state) => {
        if (chatAttempt.current !== attempt) return;
        if (state.status === 'downloading') {
          setChat({
            status: 'loading',
            bytesLoaded: state.bytesLoaded ?? 0,
            bytesTotal: state.bytesTotal ?? 0,
            backend: state.backend ?? 'wasm',
          });
        }
      },
    })
      .then(async (workerConversation) => {
        if (chatAttempt.current !== attempt) {
          void workerConversation?.dispose().catch(() => {});
          return;
        }

        if (workerConversation) {
          conversationRef.current = workerConversation;
          setChat({
            status: 'ready',
            backend: 'wasm',
            loadMs: 0,
            fromCache: true,
          });
          void checkAllModelCaches();
          return;
        }

        // Fallback: If Web Worker is unavailable, load via standard in-memory pipeline
        const loadedContainer: { current: LoadedModel | null } = { current: null };
        const conversation = await createConversation({
          role,
          load: async () => {
            const loaded = await loadModel({
              role,
              onState: (state) => {
                if (chatAttempt.current !== attempt) return;
                if (state.status === 'downloading') {
                  setChat({
                    status: 'loading',
                    bytesLoaded: state.bytesLoaded,
                    bytesTotal: state.bytesTotal,
                    backend: state.backend,
                  });
                } else if (state.status === 'failed') {
                  if (state.reason.kind === 'unsupported' || state.reason.kind === 'load' || state.reason.kind === 'fetch') {
                    lastFailedMessage = state.reason.message;
                  }
                }
              },
            });
            loadedContainer.current = loaded;
            return { pipeline: loaded.pipeline, backend: loaded.backend };
          },
        });

        if (chatAttempt.current !== attempt) {
          void conversation?.dispose().catch(() => {});
          return;
        }
        if (!conversation || !loadedContainer.current) {
          setChat({ status: 'failed', message: lastFailedMessage });
          return;
        }
        conversationRef.current = conversation;
        setChat({
          status: 'ready',
          backend: loadedContainer.current.backend,
          loadMs: loadedContainer.current.loadMs,
          fromCache: loadedContainer.current.fromCache,
        });
        void checkAllModelCaches();
      })
      .catch(() => {
        if (chatAttempt.current !== attempt) return;
        setChat({ status: 'failed', message: lastFailedMessage });
      });
  }, [isDownloading, checkAllModelCaches]);

  const handleSelectModel = useCallback((item: ModelListItem) => {
    if (isDownloading) return;
    setIsModelPickerOpen(false);
    if (item.role === 'none') {
      setSelectedModelChoice('none');
      localStorage.setItem('portfolio-agent-selected-model', 'none');
      if (conversationRef.current) {
        void conversationRef.current.dispose();
        conversationRef.current = null;
        setChat({ status: 'idle' });
      }
      if (embedderRef.current) {
        void embedderRef.current.dispose();
        embedderRef.current = null;
        setSemantic({ status: 'unavailable' });
        setBrain({ status: 'idle' });
      }
      return;
    }

    if (cachedModels[item.role]) {
      setSelectedModelChoice(item.role);
      localStorage.setItem('portfolio-agent-selected-model', item.role);
      if (item.role === 'embedding') {
        if (semantic.status !== 'ready') {
          startModel();
        }
        if (conversationRef.current) {
          void conversationRef.current.dispose();
          conversationRef.current = null;
          setChat({ status: 'idle' });
        }
      } else if (item.role === 'conversation' || item.role === 'fluent' || item.role === 'smollm' || item.role === 'smollm2_portfolio_custom') {
        const chatRole = item.role as 'conversation' | 'fluent' | 'smollm' | 'smollm2_portfolio_custom';
        if (semantic.status !== 'ready') {
          startModel().then((ok) => {
            if (ok && chat.status !== 'ready') {
              startChat(chatRole);
            }
          });
        } else {
          if (chat.status !== 'ready') {
            startChat(chatRole);
          }
        }
      }
    } else {
      setPendingDownloadModel(item);
    }
  }, [isDownloading, cachedModels, semantic.status, brain.status, chat.status, startModel, startChat]);

  const handleConfirmDownload = useCallback((item: ModelListItem) => {
    if (isDownloading) return;
    setPendingDownloadModel(null);
    setSelectedModelChoice(item.role);
    localStorage.setItem('portfolio-agent-selected-model', item.role);

    if (item.role === 'embedding') {
      startModel();
    } else if (item.role === 'conversation' || item.role === 'fluent' || item.role === 'smollm' || item.role === 'smollm2_portfolio_custom') {
      const chatRole = item.role as 'conversation' | 'fluent' | 'smollm' | 'smollm2_portfolio_custom';
      const needsEmbeddingDownload = !cachedModels['embedding'] || semantic.status !== 'ready';
      if (needsEmbeddingDownload) {
        startModel().then((ok) => {
          if (ok) {
            startChat(chatRole);
          }
        });
      } else {
        startChat(chatRole);
      }
    }
  }, [isDownloading, cachedModels, semantic.status, startModel, startChat]);

  const handleRemoveModel = useCallback(async (e: React.MouseEvent, item: ModelListItem) => {
    e.stopPropagation();
    if (isDownloading || !item.url || item.role === 'none') return;

    await deleteCachedModel(item.url);
    await checkAllModelCaches();

    if (selectedModelChoice === item.role) {
      if (item.role === 'embedding') {
        if (embedderRef.current) {
          void embedderRef.current.dispose();
          embedderRef.current = null;
        }
        setBrain({ status: 'idle' });
        setSemantic({ status: 'unavailable' });
      } else {
        if (conversationRef.current) {
          void conversationRef.current.dispose();
          conversationRef.current = null;
        }
        setChat({ status: 'idle' });
      }
      setSelectedModelChoice('none');
      localStorage.setItem('portfolio-agent-selected-model', 'none');
    }
  }, [isDownloading, checkAllModelCaches, selectedModelChoice]);

  useEffect(() => {
    let active = true;
    const saved = localStorage.getItem('portfolio-agent-selected-model') as ModelChoiceId | null;
    void checkAllModelCaches().then((cachedMap) => {
      if (!active) return;
      if (saved && ['embedding', 'conversation', 'fluent', 'smollm', 'smollm2_portfolio_custom', 'none'].includes(saved)) {
        if (saved === 'none' || cachedMap[saved]) {
          setSelectedModelChoice(saved);
          if (saved === 'embedding') {
            startModel();
          } else if (saved === 'conversation' || saved === 'fluent' || saved === 'smollm' || saved === 'smollm2_portfolio_custom') {
            const chatRole = saved as 'conversation' | 'fluent' | 'smollm' | 'smollm2_portfolio_custom';
            startModel().then(() => {
              startChat(chatRole);
            });
          }
        } else {
          setSelectedModelChoice('none');
        }
      }
    });
    const cleanup = () => {
      active = false;
    };
    return cleanup;
  }, [checkAllModelCaches]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (modelPickerRef.current && !modelPickerRef.current.contains(event.target as Node)) {
        setIsModelPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    const cleanup = () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
    return cleanup;
  }, []);

  const summary = describeBrain(brain);

  // When a local LLM becomes ready, let the MODEL open the conversation (no canned banner / random greeting).
  const welcomedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!LLM_CHOICES.has(selectedModelChoice)) {
      welcomedForRef.current = null;
      return;
    }
    if (chat.status !== 'ready' || state.status !== 'ready' || busy || turns.length > 0) return;
    if (welcomedForRef.current === selectedModelChoice) return;
    welcomedForRef.current = selectedModelChoice;
    void ask('Hi', { welcome: true });
  }, [selectedModelChoice, chat.status, state.status, busy, turns.length, ask]);

  return (
    <div
      className={`${styles.widget}${open ? ` ${styles.widgetOpen}` : ''}${isEnlarged ? ` ${styles.widgetEnlarged}` : ''}`}
      data-appearance={appearance}
    >
      {!open ? (
        <button
          type="button"
          className={styles.launcher}
          onClick={onOpen}
          aria-expanded="false"
          aria-label="Ask the portfolio"
          ref={launcherRef}
        >
          <BotIcon className={styles.launcherIcon} appearance={appearance} />
          <span className={styles.launcherText}>Ask the portfolio</span>
        </button>
      ) : null}

      {open ? (
        <section
          className={`${styles.panel}${isEnlarged ? ` ${styles.panelEnlarged}` : ''}`}
          data-appearance={appearance}
          aria-label="Ask the portfolio"
          ref={panelRef}
          onKeyDown={(event) => {
            /*
             * A focus trap.
             *
             * Tab has to stay inside the panel while it is open, because the panel is
             * a dialog in everything but name and the page behind it is still there:
             * a reader tabbing onward lands on page content they cannot see, with no
             * indication of where focus went. `Escape` is handled on the composer
             * already; this catches it anywhere in the panel.
             *
             * Only the standard Tab and Shift+Tab are intercepted. Every other key is
             * left alone — in particular a modifier held with Tab, which is a
             * deliberate "let me out" gesture in some setups and must not be swallowed.
             */
            if (event.key !== 'Tab') return;
            const panel = panelRef.current;
            if (!panel) return;

            const focusable = panel.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
            );
            if (focusable.length === 0) return;

            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (!first || !last) return;

            const active = document.activeElement;
            if (event.shiftKey && (active === first || !panel.contains(active))) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && active === last) {
              event.preventDefault();
              first.focus();
            }
          }}
        >
          <header className={styles.head}>
            <div>
              <h2 className={styles.title}>Ask the portfolio</h2>
              <p className={styles.subtitle}>
                Answered from the content file. Nothing here is recalled.
              </p>
            </div>
            <div className={styles.headActions}>
              <button
                type="button"
                className={styles.enlarge}
                onClick={() => setIsEnlarged((prev) => !prev)}
                aria-label={isEnlarged ? 'Minimize chatbot' : 'Enlarge chatbot'}
                title={isEnlarged ? 'Minimize' : 'Enlarge'}
              >
                {isEnlarged ? (
                  <svg
                    className={styles.enlargeIcon}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M8 3v5H3M16 3v5h5M8 21v-5H3M16 21v-5h5" />
                  </svg>
                ) : (
                  <svg
                    className={styles.enlargeIcon}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                  </svg>
                )}
              </button>
              <button type="button" className={styles.close} onClick={closeAndRelease} aria-label="Close">
                ×
              </button>
            </div>
          </header>

          <div className={styles.modeTabs}>
            <div className={styles.tabButtonsGroup}>
              <button
                type="button"
                className={`${styles.modeTab} ${activeMode === 'assistant' ? styles.modeTabActive : ''}`}
                onClick={() => setActiveMode('assistant')}
              >
                🤖 AI Assistant
              </button>
              <button
                type="button"
                className={`${styles.modeTab} ${activeMode === 'direct' ? styles.modeTabActive : ''}`}
                onClick={() => setActiveMode('direct')}
              >
                🟢 Direct (P2P)
              </button>
            </div>
            <Link
              href="/direct"
              className={styles.hostTabLink}
              title="Are you the portfolio owner? Open Host Mode (/direct)"
              onClick={closeAndRelease}
            >
              🔑 Host (/direct)
            </Link>
          </div>

          {activeMode === 'direct' ? (
            <DirectChatPanel
              onSwitchToAssistant={() => setActiveMode('assistant')}
              ownerName={knowledgeRef.current?.profile.name}
              onClose={closeAndRelease}
            />
          ) : (
            <>
          {webgpuFallbackNotice ? (
            <div className={styles.fallbackWarning}>
              <span className={styles.fallbackWarningText}>⚡ {webgpuFallbackNotice}</span>
              <button
                type="button"
                className={styles.fallbackWarningDismiss}
                onClick={() => setWebgpuFallbackNotice(null)}
                aria-label="Dismiss notice"
              >
                ×
              </button>
            </div>
          ) : null}

          {state.status === 'loading' ? (
            <p className={styles.status}>Reading the portfolio…</p>
          ) : null}

          {state.status === 'failed' ? (
            <p className={styles.status}>
              The portfolio could not be loaded, so there is nothing to answer from. No partial answer
              is offered in its place.
            </p>
          ) : null}

          <div className={styles.log} ref={logRef} aria-live="polite" aria-atomic="false">
            {turns.every((t) => t.welcome) && state.status === 'ready' ? (
              <div className={styles.suggestions}>
                <p className={styles.suggestionsLead}>Try one of these:</p>
                {SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    className={styles.suggestion}
                    onClick={() => void ask(suggestion)}
                    disabled={busy || isDownloading}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            ) : null}

            {/*
             * The greeting, shown only once a model is actually loaded.
             *
             * Seeded from the browser clock rather than the payload's `generatedAt`,
             * which is when the content file was built — quoting that would present a
             * build date as if it were today's. `generatedAt` is deliberately unused
             * here for exactly that reason.
             */}
            {/* Real measured timings, and active model indicator. */}
            {chat.status === 'ready' ? (
              <p className={styles.brainTimings}>
                {AVAILABLE_MODELS.find((m) => m.role === selectedModelChoice)?.name || 'Conversational LLM (Vector + LLM)'} · {chat.backend.toUpperCase()}
                {chat.fromCache ? ' · already downloaded' : ` · loaded in ${formatSeconds(chat.loadMs)}`}
                {inferenceMs !== null ? ` · last question in ${formatSeconds(inferenceMs)}` : ''}
              </p>
            ) : semantic.status === 'ready' ? (
              <p className={styles.brainTimings}>
                Semantic Search (all-MiniLM-L6-v2) · {semantic.chunks} passages indexed
                {inferenceMs !== null ? ` · last question in ${formatSeconds(inferenceMs)}` : ''}
              </p>
            ) : null}

            {(() => {
              const knowledge = knowledgeRef.current;
              const validRoutes = new Set<string>();
              if (knowledge) {
                for (const t of knowledge.navigation) {
                  validRoutes.add(t.href);
                }
                for (const rec of knowledge.records) {
                  if (rec.href) validRoutes.add(rec.href);
                }
              }
              // Common base static routes
              validRoutes.add('/');
              validRoutes.add('/explore');
              validRoutes.add('/startup');
              validRoutes.add('/future');
              validRoutes.add('/colophon');
              validRoutes.add('/copy');

              return turns.map((turn) => (
                <Turn
                  key={turn.id}
                  turn={turn}
                  cardPlan={cardPlans.get(turn.id)}
                  validRoutes={validRoutes}
                />
              ));
            })()}
          </div>

          {/*
            The optional model, below the conversation rather than above it. The
            agent is already useful, so this has to read as an offer and not as a
            prerequisite — anything that looks like a gate would misrepresent what
            the site does by default.
          */}
          <section
            className={`${styles.brain} ${
              brain.status === 'ready' || chat.status === 'ready'
                ? styles.brainReady
                : brain.status === 'failed' || chat.status === 'failed'
                  ? styles.brainError
                  : ''
            }`}
            aria-label="Optional language model"
          >
            {brain.status === 'downloading' ? (
              <div className={styles.brainProgress}>
                <div
                  role="progressbar"
                  className={styles.brainTrack}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progressPercent(brain)}
                  aria-label="Model download"
                >
                  <div
                    className={styles.brainFill}
                    style={{ width: `${progressPercent(brain)}%` }}
                  />
                </div>
                <p className={styles.brainNote}>
                  {formatBytes(brain.bytesLoaded)} of {formatBytes(brain.bytesTotal)}. Downloading ONNX weights...
                </p>
              </div>
            ) : null}

            {semantic.status === 'ready' ? (
              <p className={styles.brainNote}>
                🧠 <strong>Semantic Search Active (all-MiniLM-L6-v2):</strong> Searching concepts & meaning across {semantic.chunks} passages in local memory.
              </p>
            ) : null}

            {semantic.status === 'failed' ? (
              <p className={styles.brainNote}>{semantic.message}</p>
            ) : null}

            {semantic.status === 'indexing' ? (
              <div className={styles.brainProgress}>
                <div
                  role="progressbar"
                  className={styles.brainTrack}
                  aria-valuemin={0}
                  aria-valuemax={semantic.total || 100}
                  aria-valuenow={semantic.total > 0 ? semantic.done : undefined}
                  aria-label="Indexing the portfolio for matching"
                >
                  <div
                    className={styles.brainFill}
                    style={{ width: `${semantic.total > 0 ? (semantic.done / semantic.total) * 100 : 100}%` }}
                  />
                </div>
                <p className={styles.brainNote}>
                  {semantic.total > 0
                    ? `Indexing ${semantic.done} of ${semantic.total} passages into local vector space.`
                    : 'Initializing neural engine & vector index...'}
                </p>
              </div>
            ) : null}

            {brain.status === 'failed' && brain.reason.kind !== 'cancelled' ? (
              <div className={styles.brainActions}>
                <button type="button" className={styles.brainButton} onClick={startModel}>
                  Try again
                </button>
                <span className={styles.brainNote}>
                  Answers are unaffected — they come from the content file.
                </span>
              </div>
            ) : null}

            {chat.status === 'loading' ? (
              <div className={styles.brainProgress}>
                {chat.bytesTotal ? (
                  <div
                    role="progressbar"
                    className={styles.brainTrack}
                    aria-valuemin={0}
                    aria-valuemax={chat.bytesTotal}
                    aria-valuenow={chat.bytesLoaded ?? 0}
                    aria-label="Conversational model download"
                  >
                    <div
                      className={styles.brainFill}
                      style={{
                        width: `${progressPercent({
                          status: 'downloading',
                          bytesLoaded: chat.bytesLoaded ?? 0,
                          bytesTotal: chat.bytesTotal,
                          backend: chat.backend ?? 'wasm',
                          role: 'conversation',
                        })}%`,
                      }}
                    />
                  </div>
                ) : (
                  <div
                    role="progressbar"
                    className={styles.brainTrack}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={undefined}
                    aria-label="Conversational model download"
                  >
                    <div className={styles.brainFill} style={{ width: '100%' }} />
                  </div>
                )}
                <p className={styles.brainNote}>
                  {chat.bytesTotal ? (
                    <>
                      {chat.backend ? `${chat.backend.toUpperCase()} · ` : ''}
                      {formatBytes(chat.bytesLoaded ?? 0)} of{' '}
                      {formatBytes(chat.bytesTotal)}. Downloading ONNX weights...
                      {selectedModelChoice === 'smollm2_portfolio_custom' && (
                        <span style={{ display: 'block', fontSize: 'var(--text-fine)', opacity: 0.9, marginTop: '2px', color: 'var(--status-info)' }}>
                          ★ This is a fine-tuned version of smollm2_portfolio.
                        </span>
                      )}
                    </>
                  ) : (
                    <>
                      {selectedModelChoice === 'smollm2_portfolio_custom'
                        ? 'Loading SmolLM2 360M Custom (fine-tuned version of smollm2_portfolio)...'
                        : 'Loading the conversational model...'}
                    </>
                  )}
                </p>
              </div>
            ) : null}

            {chat.status === 'failed' ? (
              <div className={styles.brainActions}>
                <p className={styles.brainNote}>{chat.message} Answers are unaffected.</p>
                <button type="button" className={styles.brainButton} onClick={() => startChat(selectedModelChoice !== 'none' && selectedModelChoice !== 'embedding' ? selectedModelChoice : 'conversation')}>
                  Try again
                </button>
              </div>
            ) : null}
          </section>

          <form
            className={styles.composer}
            onSubmit={(event) => {
              event.preventDefault();
              void ask(draft);
            }}
          >
            <div className={styles.composerBar}>
              <div className={styles.composerControlsRow}>
                <div className={styles.modelPickerWrapper} ref={modelPickerRef}>
                  <button
                    type="button"
                    className={`${styles.modelPickerTrigger}${isDownloading || busy ? ` ${styles.modelPickerTriggerDisabled}` : ''}`}
                    onClick={() => {
                      if (!isDownloading && !busy) {
                        setIsModelPickerOpen((prev) => !prev);
                      }
                    }}
                    disabled={isDownloading || busy}
                    aria-expanded={isModelPickerOpen}
                    aria-label="Select Model"
                  >
                    <span className={styles.modelPickerPlus}>+</span>
                    <span className={styles.modelPickerName}>
                      {AVAILABLE_MODELS.find((m) => m.role === selectedModelChoice)?.name || 'Without Model'}
                    </span>
                    <span className={styles.modelPickerChevron}>{isModelPickerOpen ? '▲' : '▼'}</span>
                  </button>

                  {isModelPickerOpen && !isDownloading && !busy && (
                    <div className={styles.modelPopover}>
                      <div className={styles.modelPopoverHeader}>Model</div>
                      <div className={styles.modelPopoverList}>
                        {AVAILABLE_MODELS.map((item) => {
                          const isSelected = selectedModelChoice === item.role;
                          const isDownloaded = cachedModels[item.role];
                          return (
                            <div
                              key={item.role}
                              className={`${styles.modelPopoverItem}${isSelected ? ` ${styles.modelPopoverItemSelected}` : ''}`}
                              role="group"
                              aria-label={item.name}
                            >
                              <button
                                type="button"
                                className={styles.modelPopoverItemLeft}
                                onClick={() => handleSelectModel(item)}
                                aria-pressed={isSelected}
                                style={{ background: 'transparent', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left', flex: 1, color: 'inherit' }}
                              >
                                <span className={styles.modelCheckmark} aria-hidden="true">{isSelected ? '✓' : ''}</span>
                                <div className={styles.modelPopoverItemText}>
                                  <span className={styles.modelPopoverItemTitle}>{item.name}</span>
                                  <span className={styles.modelPopoverItemSubtitle}>
                                    {item.badge} · {item.size}
                                  </span>
                                </div>
                              </button>
                              <div className={styles.modelPopoverItemRight}>
                                {item.role !== 'none' && isDownloaded ? (
                                  <button
                                    type="button"
                                    className={styles.modelRemoveBtn}
                                    title="Remove model from cache"
                                    aria-label={`Remove ${item.name} from cache`}
                                    onClick={(e) => void handleRemoveModel(e, item)}
                                  >
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                                      <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2" />
                                    </svg>
                                  </button>
                                ) : item.role !== 'none' && !isDownloaded ? (
                                  <span className={styles.modelNotDownloadedTag}>Download</span>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {/* Token Context Usage & Session Reset */}
                {(() => {
                  const draftTokens = estimateTokens(draft);
                  const isNearInputLimit = draftTokens > MAX_INPUT_QUESTION_TOKENS * 0.8;
                  const hasConversation = turns.length > 0;

                  return (
                    <div className={styles.tokenCounter}>
                      <span className={isNearInputLimit ? styles.tokenWarning : undefined} title="Tokens for current input">
                        {draftTokens > 0 ? `${draftTokens} / ${MAX_INPUT_QUESTION_TOKENS} tokens` : `${MAX_INPUT_QUESTION_TOKENS} max tokens`}
                      </span>
                      {hasConversation && (
                        <button
                          type="button"
                          className={styles.contextResetBtn}
                          disabled={busy || isDownloading}
                          onClick={() => {
                            welcomedForRef.current = null;
                            setTurns([]);
                            standardEngineRef.current?.clearHistory();
                            conversationalEngineRef.current?.clearHistory();
                            if (state.status === 'ready') state.engine.clearHistory();
                            setDraft('');
                          }}
                          title="Reset conversation context and start fresh"
                        >
                          Clear Context
                        </button>
                      )}
                    </div>
                  );
                })()}
              </div>

              {(() => {
                const isSelectedModelPreparing =
                  (selectedModelChoice === 'embedding' && semantic.status !== 'ready' && semantic.status !== 'failed') ||
                  ((selectedModelChoice === 'conversation' || selectedModelChoice === 'fluent' || selectedModelChoice === 'smollm' || selectedModelChoice === 'smollm2_portfolio_custom') && chat.status !== 'ready' && chat.status !== 'failed');
                const isSelectedModelUnsupported =
                  (selectedModelChoice === 'embedding' && semantic.status === 'failed') ||
                  ((selectedModelChoice === 'conversation' || selectedModelChoice === 'fluent' || selectedModelChoice === 'smollm' || selectedModelChoice === 'smollm2_portfolio_custom') && chat.status === 'failed');
                const selectedModelName = AVAILABLE_MODELS.find((m) => m.role === selectedModelChoice)?.name ?? 'Model';

                return (
                  <>
                    {isSelectedModelPreparing && (
                      <div className={styles.composerLoadingBanner}>
                        <span className={styles.composerLoadingDot} />
                        <span>
                          {selectedModelChoice === 'smollm2_portfolio_custom'
                            ? 'SmolLM2 360M Portfolio Custom (fine-tuned version of smollm2_portfolio) is loading into browser memory... Please wait before asking.'
                            : `${selectedModelName} is loading into browser memory... Please wait before asking.`}
                        </span>
                      </div>
                    )}
                    {isSelectedModelUnsupported && (
                      <div className={styles.composerLoadingBanner}>
                        <span>
                          ⚠️ Model is not supported on your device or browser. Please try a supported browser or device.
                        </span>
                      </div>
                    )}
                    <div className={styles.inputRow}>
                      <textarea
                        ref={inputRef}
                        className={styles.input}
                        aria-label="Ask the portfolio assistant"
                        value={draft}
                        rows={2}
                        placeholder={
                          busy
                            ? 'Thinking and generating answer...'
                            : isSelectedModelUnsupported
                              ? 'Model is not supported on your device or browser.'
                              : isSelectedModelPreparing
                                ? selectedModelChoice === 'smollm2_portfolio_custom'
                                  ? 'SmolLM2 360M Custom (fine-tuned version of smollm2_portfolio) is loading, please wait...'
                                  : `${selectedModelName} is loading, please wait...`
                                : 'Ask about a technology, or paste a job description.'
                        }
                        onChange={(event) => setDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault();
                            void ask(draft);
                            return;
                          }
                          if (event.key === 'Escape') closeAndRelease();
                        }}
                        disabled={state.status !== 'ready' || busy || isSelectedModelPreparing || isSelectedModelUnsupported}
                      />
                      <button
                        type="submit"
                        className={styles.send}
                        disabled={
                          state.status !== 'ready' ||
                          busy ||
                          isSelectedModelPreparing ||
                          isSelectedModelUnsupported ||
                          draft.trim().length === 0
                        }
                      >
                        Ask
                      </button>
                    </div>
                  </>
                );
              })()}
            </div>
          </form>

          {pendingDownloadModel && (() => {
            const isConversational = pendingDownloadModel.role === 'conversation' || pendingDownloadModel.role === 'fluent' || pendingDownloadModel.role === 'smollm' || pendingDownloadModel.role === 'smollm2_portfolio_custom';
            const alsoNeedsEmbedding = isConversational && !cachedModels['embedding'];
            const embeddingBytes = modelForRole('embedding').artifact.bytes;
            const modelBytes = pendingDownloadModel.role !== 'none' ? modelForRole(pendingDownloadModel.role).artifact.bytes : 0;
            const totalDownloadSize = alsoNeedsEmbedding
              ? formatMb(modelBytes + embeddingBytes)
              : pendingDownloadModel.size;

            return (
              <div className={styles.modalBackdrop}>
                <div className={styles.modalCard}>
                  <h3 className={styles.modalTitle}>Download {pendingDownloadModel.name}?</h3>
                  {pendingDownloadModel.role === 'smollm2_portfolio_custom' && (
                    <p className={styles.brainNote} style={{ marginBottom: '8px', color: 'var(--accent-primary, #60a5fa)', fontWeight: 500 }}>
                      ★ Note: This model is a custom fine-tuned version of smollm2_portfolio.
                    </p>
                  )}
                  <p className={styles.modalBody}>
                    {alsoNeedsEmbedding ? (
                      <>
                        This conversational AI runs 100% locally in your browser using RAG (Retrieval-Augmented Generation).
                        It will download <strong>{pendingDownloadModel.name} ({pendingDownloadModel.size})</strong> and the required <strong>Semantic Search Embeddings model ({formatMb(embeddingBytes)})</strong> for grounded factual answers.
                        <br /><br />
                        Total download: <strong>{totalDownloadSize}</strong>. Weights stay saved in your device browser cache.
                      </>
                    ) : (
                      <>
                        This model ({pendingDownloadModel.size}) is not downloaded yet. It will run 100% locally in your browser and stay saved in your device storage so you don&apos;t need to download it again.
                      </>
                    )}
                  </p>
                  <div className={styles.modalActions}>
                    <button
                      type="button"
                      className={styles.modalCancelBtn}
                      onClick={() => setPendingDownloadModel(null)}
                      disabled={isDownloading}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className={styles.modalConfirmBtn}
                      onClick={() => handleConfirmDownload(pendingDownloadModel)}
                      disabled={isDownloading}
                    >
                      Download ({totalDownloadSize})
                    </button>
                  </div>
                </div>
              </div>
            );
          })()}
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}

/**
 * One question and its answer.
 *
 * `cardPlan` is the engine's decision about where each card leads, recomputed when the
 * answer arrived and again when the reader's route changed. It is passed in rather than
 * read from context because a turn is a record of what was asked, and the destinations
 * it offers depend on where the reader is standing now — not on when they asked.
 */
function Turn({
  turn,
  cardPlan,
  validRoutes,
}: {
  turn: Turn;
  cardPlan?: Map<string, CardPlan>;
  validRoutes?: Set<string>;
}) {
  const { answer } = turn;
  const cardsPointHere =
    cardPlan !== undefined &&
    [...cardPlan.values()].some((plan) => plan.action.kind === 'anchor' && plan.action.note.length > 0);

  /*
   * A `compare` proposal becomes an offer, and an offer has a consequence the reader
   * cannot see from the link text alone: opening it replaces the page they are on.
   * `planAction` returns the note saying so, and it is rendered once per turn rather
   * than repeated on every card, because a panel where five cards each carry the same
   * warning reads as five separate problems.
   */
  const compareNote = ((): string | null => {
    if (cardPlan === undefined) return null;
    for (const plan of cardPlan.values()) {
      // Narrowed inside the loop rather than in a predicate, because `ActionPlan` is a
      // union and the check that matters is on `note` being non-empty, not on the kind
      // alone — an `offer` with an empty note would render an empty paragraph.
      if (plan.action.kind === 'offer' && plan.action.note.length > 0) return plan.action.note;
    }
    return null;
  })();

  return (
    <article className={styles.turn}>
      {turn.welcome ? null : (
        <>
      {/* User Message (Right Side) */}
      <div className={styles.userMessageRow}>
        <div className={styles.userBubble}>
          <div className={styles.messageSender}>You</div>
          <p className={styles.question}>{turn.question}</p>
        </div>
        <div className={styles.userAvatar} aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
            <circle cx="12" cy="7" r="4" />
          </svg>
        </div>
      </div>

        </>
      )}

      {/* Agent Response (Left Side) */}
      <div className={styles.agentMessageRow}>
        <div className={styles.agentAvatar} aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect width="18" height="18" x="3" y="3" rx="2" />
            <path d="M9 9h.01M15 9h.01M8 15h8" />
          </svg>
        </div>
        <div className={styles.agentBubble}>
          <div className={styles.agentHeader}>
            <span className={styles.messageSender}>
              {turn.modelName || 'Portfolio OS Agent'}
            </span>
          </div>

          {!answer ? (
            <div className={styles.pendingRow}>
              <span className={styles.pendingDot} />
              <p className={styles.pending}>{turn.pendingMessage ?? 'Checking the records…'}</p>
            </div>
          ) : (
            <>
              <div className={styles.answer}>
                <ReactMarkdown
                  components={{
                    a: ({ href, children, ...props }) => {
                      if (!href) return <span {...props}>{children}</span>;
                      const isExternal =
                        href.startsWith('http://') ||
                        href.startsWith('https://') ||
                        href.startsWith('mailto:');
                      if (isExternal) {
                        return (
                          <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
                            {children}
                          </a>
                        );
                      }

                      // Check internal route against verified routes
                      const cleanHref = href.split('#')[0] || '/';
                      const isValidRoute = !validRoutes || validRoutes.size === 0 || validRoutes.has(cleanHref) || validRoutes.has(href);
                      if (!isValidRoute) {
                        // Render as plain text if link is unverified
                        return <span {...props}>{children}</span>;
                      }

                      return (
                        <Link href={href} {...props}>
                          {children}
                        </Link>
                      );
                    },
                  }}
                >
                  {answer.text}
                </ReactMarkdown>
              </div>

              {answer.match ? <MatchBar answer={answer} /> : null}
              {answer.match ? <Breakdown match={answer.match} /> : null}

              {answer.cards.length > 0 ? (
                <ul className={styles.cards}>
                  {answer.cards.map((card) => {
                    /*
                     * The destination, decided by the engine rather than by the template.
                     *
                     * `planAction` has already passed this through the navigation
                     * registry, so the href here is one the site actually has — the widget
                     * does not get to decide that. What it decides is *which* link: a plain
                     * route from anywhere else, or an in-page anchor once the reader is on
                     * that page, where navigating would reload it and lose their place.
                     *
                     * A card that plans nothing is omitted rather than rendered dead. In
                     * practice that does not happen for `navigate`, which every card uses —
                     * the branch is here so an unplannable card cannot render as a dead link
                     * if the action kinds ever widen.
                     */
                    const plan = cardPlan?.get(card.key);
                    if (!plan || plan.action.kind === 'none') return null;

                    return (
                      <li key={card.key}>
                        <Link
                          className={styles.card}
                          href={plan.action.kind === 'anchor' ? plan.action.href : card.href}
                          title={plan.action.kind === 'anchor' ? plan.action.note : undefined}
                        >
                          <span className={styles.cardKind}>{card.kind}</span>
                          <span className={styles.cardName}>{card.name}</span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {/*
               * The "you are already here" case, stated once rather than per card.
               *
               * Only when at least one card is pointing at the current page, because a
               * reader who was not expecting it would otherwise see a tooltip explaining
               * something they never did.
               */}
              {cardsPointHere ? (
                <p className={styles.caveatNote}>
                  Already on this page, so those links point at the record itself.
                </p>
              ) : null}

              {compareNote ? <p className={styles.caveatNote}>{compareNote}</p> : null}

              {answer.caveats.length > 0 ? (
                <ul className={styles.caveats}>
                  {answer.caveats.map((caveat) => (
                    <li key={caveat}>{caveat}</li>
                  ))}
                </ul>
              ) : null}

              {turn.modelName ? (
                <div className={styles.turnModelFooter}>
                  <span className={styles.turnModelBadge}>
                    {turn.modelName}
                  </span>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </article>
  );
}

/**
 * The two figures are shown separately, and the distinction is the point.
 *
 * The headline counts requirements the portfolio never mentions; the second
 * counts only those it does. Collapsing them into one number would let a
 * portfolio look stronger than it is by being incomplete.
 */
function MatchBar({ answer }: { answer: AgentAnswer }) {
  const match = answer.match;
  if (!match) return null;

  return (
    <div className={styles.match}>
      <div className={styles.matchRow}>
        <span className={styles.matchLabel}>Against the requirements</span>
        <span className={styles.matchValue}>{match.score}%</span>
      </div>
      <div className={styles.matchRow}>
        <span className={styles.matchLabel}>Of what is documented</span>
        <span className={styles.matchValue}>{match.documentedOnlyScore}%</span>
      </div>
      <div className={styles.matchFoot}>
        <span className={styles.grade}>{match.grade.replace(/-/g, ' ')}</span>
        {match.requirements.length > 0 ? (
          <span className={styles.matchCount}>
            {match.requirements.length} requirement{match.requirements.length === 1 ? '' : 's'}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The four states, in the order a reader should meet them.
 *
 * This is the part of a match answer that carries the reasoning. Two percentages
 * tell a reader how good the fit is; they do not tell them which requirement to
 * look at next, or why the one they care about scored the way it did.
 *
 * Grouped by state rather than listed in scoring order, so the gap is visible
 * without reading every row — which is the only reason anyone reads this.
 */
const STATE_ORDER = [
  'strong',
  'partial',
  'documented-uncorroborated',
  'unverified',
] as const satisfies readonly RequirementScore['state'][];

const STATE_LABEL: Record<RequirementScore['state'], string> = {
  strong: 'Strong evidence',
  partial: 'Partial evidence',
  'documented-uncorroborated': 'Documented, not corroborated',
  unverified: 'Not documented',
};

const LEVEL_LABEL: Record<RequirementScore['level'], string> = {
  required: 'required',
  preferred: 'preferred',
  unknown: 'importance not stated',
};

function Breakdown({ match }: { match: MatchResult }) {
  // Ambiguous terms are held out of the arithmetic by the scorer. They are shown
  // anyway, in their own note, because a requirement that quietly vanished from
  // the maths reads as a requirement that was met.
  const scored = match.requirements.filter((requirement) => !requirement.ambiguous);
  const ambiguous = match.requirements.filter((requirement) => requirement.ambiguous);

  if (scored.length === 0 && ambiguous.length === 0) return null;

  const groups = STATE_ORDER.map((state) => ({
    state,
    items: scored.filter((requirement) => requirement.state === state),
  })).filter((group) => group.items.length > 0);

  return (
    <div className={styles.breakdown}>
      {groups.map((group) => (
        <section key={group.state} className={styles.breakdownGroup}>
          <h3 className={styles.breakdownHead}>
            <span className={styles.breakdownState}>{STATE_LABEL[group.state]}</span>
            <span className={styles.breakdownCount}>{group.items.length}</span>
          </h3>
          <ul className={styles.breakdownList}>
            {group.items.map((requirement) => (
              <li key={requirement.term} className={styles.breakdownItem}>
                <span className={styles.breakdownTerm}>
                  {requirement.best?.href ? (
                    <Link className={styles.breakdownLink} href={requirement.best.href}>
                      {requirement.term}
                    </Link>
                  ) : (
                    requirement.term
                  )}
                  <span className={styles.breakdownLevel}>
                    {LEVEL_LABEL[requirement.level]}
                  </span>
                </span>
                {requirement.rationale ? (
                  <span className={styles.breakdownWhy}>{requirement.rationale}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ))}

      {ambiguous.length > 0 ? (
        <section className={styles.breakdownGroup}>
          <h3 className={styles.breakdownHead}>
            <span className={styles.breakdownState}>Too ambiguous to score</span>
            <span className={styles.breakdownCount}>{ambiguous.length}</span>
          </h3>
          <ul className={styles.breakdownList}>
            {ambiguous.map((requirement) => (
              <li key={requirement.term} className={styles.breakdownItem}>
                <span className={styles.breakdownTerm}>{requirement.term}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
