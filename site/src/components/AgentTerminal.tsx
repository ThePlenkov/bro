import {
  Fragment,
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type AgentScene,
  type BlockKind,
  blockLabels,
  kindsOf,
  type Step,
} from '../scenes/model.ts';
import {
  advance,
  type Cursor,
  compile,
  FIRST_FRAME_HOLD,
  type Frame,
  finished,
  START,
} from '../scenes/timeline.ts';

// Hand-rolled agent-terminal player. The server (and no-JS / reduced-motion
// visitors) get the finished transcript as a static frame; on the client
// the scene replays from the top unless the visitor prefers reduced motion.
// CaseGallery owns the player and the case tabs; this file owns rendering.

type Row = { frame: Frame; at: number; text: string; live: boolean };

const outTone = (step: Step) => (step.kind === 'out' ? step.tone : 'plain');
const hookEvent = (step: Step) => (step.kind === 'hook' ? step.event : '');

// One renderer per step kind; the block around it (colour, chip, tint)
// comes from the step's block kind — see TerminalBody.
const render = new Map<Step['kind'], (row: Row) => ReactNode>([
  [
    'user',
    ({ text, live }) => (
      <div className="at-line at-user">
        <span className="at-user-prompt">❯</span> {text}
        {live && <Caret />}
      </div>
    ),
  ],
  ['think', ({ text }) => <div className="at-line at-think">{text}</div>],
  [
    'hook',
    ({ frame, text }) => (
      <div className="at-line at-hook">
        <span className="at-hook-event">{hookEvent(frame.step)}</span> {text}
      </div>
    ),
  ],
  [
    'agent',
    ({ text, live }) => (
      <div className="at-line at-agent">
        {text}
        {live && <Caret />}
      </div>
    ),
  ],
  [
    'cmd',
    ({ text, live }) => (
      <div className="at-line at-cmd">
        <span className="at-prompt">$</span> {text}
        {live && <Caret />}
      </div>
    ),
  ],
  [
    'out',
    ({ frame, text }) => <div className={`at-line at-out at-t-${outTone(frame.step)}`}>{text}</div>,
  ],
  ['pause', () => null],
]);

function Caret() {
  return (
    <span className="at-caret" aria-hidden="true">
      ▋
    </span>
  );
}

const fullText = (frame: Frame) => ('text' in frame.step ? frame.step.text : '');

function rowsAt(frames: Frame[], cursor: Cursor): Row[] {
  const rows = frames
    .slice(0, cursor.at)
    .map((frame, at) => ({ frame, at, text: fullText(frame), live: false }));
  const current = frames.at(cursor.at);
  if (current !== undefined && current.chars.length > 0) {
    const text = current.chars.slice(0, cursor.typed).join('');
    rows.push({ frame: current, at: cursor.at, text, live: true });
  }
  return rows;
}

interface Block {
  kind: BlockKind;
  rows: Row[];
}

// Group rows into visual blocks: consecutive rows of one kind share a block,
// except that every tool call (a cmd and its output) is a block of its own.
// Pauses render nothing and join no block.
const opensBlock = (last: Block | undefined, row: Row): boolean =>
  last?.kind !== row.frame.block || row.frame.step.kind === 'cmd';

function blocksOf(rows: Row[]): Block[] {
  const blocks: Block[] = [];
  for (const row of rows) {
    const kind = row.frame.block;
    if (kind === null) continue;
    const last = blocks.at(-1);
    if (opensBlock(last, row)) blocks.push({ kind, rows: [row] });
    else last?.rows.push(row);
  }
  return blocks;
}

/** The block kind on screen right now — the legend lights it. */
const activeKind = (rows: Row[]): BlockKind | null =>
  rows.filter(row => row.frame.block !== null).at(-1)?.frame.block ?? null;

// Screen-reader transcript: the whole scene as plain text, no animation.
const speaker = new Map<Step['kind'], (step: Step) => string>([
  ['user', () => 'you: '],
  ['think', () => 'thinking: '],
  ['hook', step => `hook ${hookEvent(step)}: `],
  ['agent', () => 'agent: '],
  ['cmd', () => '$ '],
]);
const transcript = (scene: AgentScene) =>
  scene.steps
    .flatMap(step =>
      'text' in step ? [`${speaker.get(step.kind)?.(step) ?? ''}${step.text}`] : []
    )
    .join('\n');

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const sceneFrames = (scene: AgentScene | undefined) => (scene ? compile(scene) : []);

export type Player = ReturnType<typeof usePlayer>;

/**
 * Mount: a #case-{id} link picks (and pins) its case; otherwise the
 * server-rendered first transcript stays and is held, then rotation goes on.
 * Reduced motion keeps the prerendered frame still.
 */
function useLanding(scenes: AgentScene[], pick: (at: number) => void, hold: () => void) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: mount only
  useEffect(() => {
    const picked = scenes.findIndex(s => `#case-${s.id}` === window.location.hash);
    if (picked >= 0) pick(picked);
    else if (!reducedMotion()) hold();
  }, []);
}

/**
 * The gallery's player. Unpinned, it rotates through every case; once the
 * visitor picks a case (a tab, or a #case-{id} link) it loops that one
 * case — each is a single feature, short enough to watch twice.
 *
 * First frame: the server renders the first case finished. Hydration keeps
 * that transcript on screen for FIRST_FRAME_HOLD (no wipe to an empty
 * terminal), then rotation continues with the next case.
 */
export function usePlayer(scenes: AgentScene[]) {
  const [index, setIndex] = useState(0);
  const [pinned, setPinned] = useState(false);
  const scene = scenes.at(index % scenes.length);
  const frames = useMemo(() => sceneFrames(scene), [scene]);
  const [cursor, setCursor] = useState<Cursor>(() => finished(frames));
  const [playing, setPlaying] = useState(false);
  // true while the prerendered first frame is held after hydration
  const [holding, setHolding] = useState(false);

  const play = (at: number, pin: boolean) => {
    const still = reducedMotion();
    setIndex(at);
    setPinned(pin);
    setHolding(false);
    setCursor(still ? finished(sceneFrames(scenes.at(at))) : START);
    setPlaying(!still);
  };

  useLanding(
    scenes,
    at => play(at, true),
    () => {
      setHolding(true);
      setPlaying(true);
    }
  );

  useEffect(() => {
    if (!playing) return;
    const tick = advance(frames, cursor);
    const wait = holding ? FIRST_FRAME_HOLD : tick.wait;
    const timer = window.setTimeout(() => {
      setHolding(false);
      if (tick.next === null) {
        // pinned: loop the picked case; unpinned: on to the next case
        if (!pinned) setIndex(i => (i + 1) % scenes.length);
        setCursor(START);
      } else {
        setCursor(tick.next);
      }
    }, wait);
    return () => window.clearTimeout(timer);
  }, [playing, pinned, holding, cursor, frames, scenes.length]);

  const replay = () => {
    setHolding(false);
    setCursor(START);
    setPlaying(true);
  };
  const toggle = () => setPlaying(p => !p);
  const select = (at: number) => play(at, true);
  return { index, scene, frames, cursor, playing, replay, toggle, select };
}

interface TerminalProps {
  player: Player;
  id?: string;
  fullscreenTarget?: RefObject<HTMLElement | null>;
  onFallbackFullscreenChange?: (active: boolean) => void;
}

export function AgentTerminal({
  player,
  id,
  fullscreenTarget,
  onFallbackFullscreenChange,
}: TerminalProps) {
  const { index, scene, frames, cursor, playing, replay, toggle } = player;
  const terminal = useRef<HTMLElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [fallbackFullscreen, setFallbackFullscreen] = useState(false);
  const fullscreenTargetRef = fullscreenTarget ?? terminal;

  useEffect(() => {
    const onFullscreenChange = () => {
      setFullscreen(document.fullscreenElement === fullscreenTargetRef.current);
      setFallbackFullscreen(false);
      onFallbackFullscreenChange?.(false);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, [fullscreenTargetRef, onFallbackFullscreenChange]);

  if (!scene) return null;
  const rows = rowsAt(frames, cursor);
  const active = activeKind(rows);
  const done = cursor.at >= frames.length;
  const progress = frames.length > 0 ? cursor.at / frames.length : 1;

  const toggleFullscreen = () => {
    const element = terminal.current;
    if (!element) return;
    if (fallbackFullscreen) {
      setFallbackFullscreen(false);
      setFullscreen(false);
      onFallbackFullscreenChange?.(false);
      return;
    }
    const target = fullscreenTargetRef.current ?? element;
    if (document.fullscreenElement === target) {
      void document.exitFullscreen();
      return;
    }
    if (document.fullscreenEnabled && target.requestFullscreen) {
      void target.requestFullscreen().catch(() => {
        setFallbackFullscreen(true);
        setFullscreen(true);
        onFallbackFullscreenChange?.(true);
      });
    } else {
      setFallbackFullscreen(true);
      setFullscreen(current => !current);
      onFallbackFullscreenChange?.(!fallbackFullscreen);
    }
  };

  return (
    <figure
      ref={terminal}
      className={`at${fallbackFullscreen ? ' at-fullscreen-fallback' : ''}`}
      id={id}
      aria-label={`Animated agent terminal: ${scene.title}`}
    >
      <TerminalBar scene={scene} active={active}>
        <span className="at-controls">
          <button
            type="button"
            onClick={toggle}
            aria-pressed={playing}
            aria-label={playing ? 'Pause animation' : 'Play animation'}
            disabled={done && !playing}
          >
            {playing ? '❚❚' : '▶'}
          </button>
          <button type="button" onClick={replay} aria-label="Replay from the start">
            ↺
          </button>
          <button
            type="button"
            onClick={toggleFullscreen}
            aria-pressed={fullscreen}
            aria-label={fullscreen ? 'Exit fullscreen' : 'Open fullscreen'}
          >
            ⛶
          </button>
        </span>
      </TerminalBar>
      <TerminalBody rows={rows} scene={index} done={done} follow={playing} />
      <div className="at-progress" aria-hidden="true">
        <span style={{ width: `${Math.min(progress, 1) * 100}%` }} />
      </div>
      <pre className="sr-only">{transcript(scene)}</pre>
      <Caption scene={scene} />
    </figure>
  );
}

/** A case's finished transcript, no player — the no-JS fallback for a tab. */
export function StaticTerminal({ scene, id }: { scene: AgentScene; id: string }) {
  const frames = compile(scene);
  const rows = rowsAt(frames, finished(frames));
  const active = activeKind(rows);
  return (
    <figure className="at" id={id} aria-label={`Agent terminal transcript: ${scene.title}`}>
      <TerminalBar scene={scene} active={active} />
      <TerminalBody rows={rows} scene={0} done follow={false} />
      <Caption scene={scene} />
    </figure>
  );
}

interface BodyProps {
  rows: Row[];
  scene: number;
  done: boolean;
  follow: boolean;
}

function TerminalBody({ rows, scene, done, follow }: BodyProps) {
  const body = useRef<HTMLDivElement>(null);
  // follow the newest line while playing (runs after every render)
  useEffect(() => {
    const el = body.current;
    if (follow && el) el.scrollTop = el.scrollHeight;
  });
  return (
    <div className="at-body" ref={body} aria-hidden="true">
      {blocksOf(rows).map(block => (
        <div className={`at-block at-k-${block.kind}`} key={`${scene}-${block.rows[0]?.at}`}>
          <span className="at-label">
            {blockLabels.get(block.kind)?.glyph} {blockLabels.get(block.kind)?.label}
          </span>
          {block.rows.map(row => (
            <Fragment key={row.at}>{render.get(row.frame.step.kind)?.(row)}</Fragment>
          ))}
        </div>
      ))}
      {done && (
        <div className="at-block at-k-user at-await">
          <div className="at-line at-user">
            <span className="at-user-prompt">❯</span> <Caret />
          </div>
        </div>
      )}
    </div>
  );
}

interface BarProps {
  scene: AgentScene;
  active: BlockKind | null;
  children?: ReactNode;
}

function TerminalBar({ scene, active, children }: BarProps) {
  return (
    <div className="at-bar">
      <span className="dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span className="at-title">
        {scene.cwd} · {scene.title}
      </span>
      <span className="at-cast" aria-hidden="true">
        {kindsOf(scene).map(kind => (
          <span key={kind} className={`at-chip at-k-${kind}${kind === active ? ' on' : ''}`}>
            {blockLabels.get(kind)?.glyph} {blockLabels.get(kind)?.label}
          </span>
        ))}
      </span>
      {children}
    </div>
  );
}

function Caption({ scene }: { scene: AgentScene }) {
  return (
    <figcaption className="at-caption">
      {scene.source} See:{' '}
      {scene.links.map((link, i) => (
        <span key={link.href}>
          {i > 0 && ', '}
          <a href={link.href}>{link.label}</a>
        </span>
      ))}
      .
    </figcaption>
  );
}
