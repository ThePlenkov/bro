import {
  Fragment,
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type AgentScene, castOf, type Persona, personas, type Step } from '../scenes/model.ts';
import { advance, type Cursor, compile, type Frame, finished, START } from '../scenes/timeline.ts';

// Hand-rolled agent-terminal player. The server (and no-JS / reduced-motion
// visitors) get the finished transcript as a static frame; on the client
// the scene replays from the top unless the visitor prefers reduced motion.
// CaseGallery owns the player and the case tabs; this file owns rendering.

type Row = { frame: Frame; at: number; text: string; live: boolean };

const prompt = (frame: Frame) => (
  <span className={`at-prompt at-c-${frame.persona}`} aria-hidden="true">
    $
  </span>
);

const render = new Map<Step['kind'], (row: Row) => ReactNode>([
  [
    'turn',
    ({ frame, text }) => (
      <div className={`at-turn at-c-${frame.persona}`}>
        <span className="at-badge">
          {personas.get(frame.persona)?.glyph} {personas.get(frame.persona)?.label}
        </span>
        <span className="at-turn-note">{text}</span>
      </div>
    ),
  ],
  [
    'say',
    ({ frame, text, live }) => (
      <div className="at-line at-say">
        <span className={`at-c-${frame.persona}`}>›</span> {text}
        {live && <Caret />}
      </div>
    ),
  ],
  [
    'cmd',
    ({ frame, text, live }) => (
      <div className="at-line at-cmd">
        {prompt(frame)} {text}
        {live && <Caret />}
      </div>
    ),
  ],
  [
    'out',
    ({ frame, text }) => (
      <div
        className={`at-line at-out at-t-${frame.step.kind === 'out' ? frame.step.tone : 'plain'}`}
      >
        {text}
      </div>
    ),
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

// Group consecutive rows by persona so each agent turn is one framed block.
function turnsOf(rows: Row[]): Row[][] {
  const turns: Row[][] = [];
  for (const row of rows) {
    const last = turns.at(-1);
    if (last !== undefined && row.frame.step.kind !== 'turn') last.push(row);
    else turns.push([row]);
  }
  return turns;
}

// Screen-reader transcript: the whole scene as plain text, no animation.
const prefix: Record<Step['kind'], string> = { turn: '— ', say: '', cmd: '$ ', out: '', pause: '' };
const speaker = (step: Step) =>
  'persona' in step ? `${personas.get(step.persona)?.label ?? step.persona}: ` : '';
const transcript = (scene: AgentScene) =>
  scene.steps
    .flatMap(step => ('text' in step ? [`${prefix[step.kind]}${speaker(step)}${step.text}`] : []))
    .join('\n');

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const sceneFrames = (scene: AgentScene | undefined) => (scene ? compile(scene) : []);

export type Player = ReturnType<typeof usePlayer>;

/**
 * The gallery's player. Unpinned, it rotates through every case; once the
 * visitor picks a case (a tab, or a #case-{id} link) it loops that one
 * case — each is a single feature, short enough to watch twice.
 */
export function usePlayer(scenes: AgentScene[]) {
  const [index, setIndex] = useState(0);
  const [pinned, setPinned] = useState(false);
  const scene = scenes.at(index % scenes.length);
  const frames = useMemo(() => sceneFrames(scene), [scene]);
  const [cursor, setCursor] = useState<Cursor>(() => finished(frames));
  const [playing, setPlaying] = useState(false);

  const play = (at: number, pin: boolean) => {
    const still = reducedMotion();
    setIndex(at);
    setPinned(pin);
    setCursor(still ? finished(sceneFrames(scenes.at(at))) : START);
    setPlaying(!still);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount only — a #case-<id> link picks the case
  useEffect(() => {
    const picked = scenes.findIndex(s => `#case-${s.id}` === window.location.hash);
    play(Math.max(picked, 0), picked >= 0);
  }, []);

  useEffect(() => {
    if (!playing) return;
    const tick = advance(frames, cursor);
    const timer = window.setTimeout(() => {
      if (tick.next === null) {
        // pinned: loop the picked case; unpinned: on to the next case
        if (!pinned) setIndex(i => (i + 1) % scenes.length);
        setCursor(START);
      } else {
        setCursor(tick.next);
      }
    }, tick.wait);
    return () => window.clearTimeout(timer);
  }, [playing, pinned, cursor, frames, scenes.length]);

  const replay = () => {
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
  const active = rows.at(-1)?.frame.persona ?? 'orchestrator';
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
      <TerminalBody rows={rows} scene={index} active={active} done={done} follow={playing} />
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
  const active = rows.at(-1)?.frame.persona ?? 'orchestrator';
  return (
    <figure className="at" id={id} aria-label={`Agent terminal transcript: ${scene.title}`}>
      <TerminalBar scene={scene} active={active} />
      <TerminalBody rows={rows} scene={0} active={active} done follow={false} />
      <Caption scene={scene} />
    </figure>
  );
}

interface BodyProps {
  rows: Row[];
  scene: number;
  active: Persona;
  done: boolean;
  follow: boolean;
}

function TerminalBody({ rows, scene, active, done, follow }: BodyProps) {
  const body = useRef<HTMLDivElement>(null);
  // follow the newest line while playing (runs after every render)
  useEffect(() => {
    const el = body.current;
    if (follow && el) el.scrollTop = el.scrollHeight;
  });
  return (
    <div className="at-body" ref={body} aria-hidden="true">
      {turnsOf(rows).map(turn => (
        <div className={`at-block at-c-${turn[0]?.frame.persona}`} key={`${scene}-${turn[0]?.at}`}>
          {turn.map(row => (
            <Fragment key={row.at}>{render.get(row.frame.step.kind)?.(row)}</Fragment>
          ))}
        </div>
      ))}
      {done && (
        <div className="at-line at-cmd">
          <span className={`at-prompt at-c-${active}`}>$</span> <Caret />
        </div>
      )}
    </div>
  );
}

interface BarProps {
  scene: AgentScene;
  active: Persona;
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
        {castOf(scene).map(id => (
          <span key={id} className={`at-chip at-c-${id}${id === active ? ' on' : ''}`}>
            {personas.get(id)?.glyph} {personas.get(id)?.label}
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
