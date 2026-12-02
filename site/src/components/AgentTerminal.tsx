import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { type AgentScene, type Persona, personas, type Step } from '../scenes/model.ts';
import { advance, type Cursor, compile, type Frame, finished, START } from '../scenes/timeline.ts';

// Hand-rolled agent-terminal player. The server (and no-JS / reduced-motion
// visitors) get the finished transcript as a static frame; on the client
// the scene replays from the top unless the visitor prefers reduced motion.

type Row = { frame: Frame; at: number; text: string; live: boolean };

const prompt = (frame: Frame) => (
  <span className={`at-prompt at-c-${frame.persona}`} aria-hidden="true">
    $
  </span>
);

const render: Record<Step['kind'], (row: Row) => ReactNode> = {
  turn: ({ frame, text }) => (
    <div className={`at-turn at-c-${frame.persona}`}>
      <span className="at-badge">
        {personas[frame.persona].glyph} {personas[frame.persona].label}
      </span>
      <span className="at-turn-note">{text}</span>
    </div>
  ),
  say: ({ frame, text, live }) => (
    <div className="at-line at-say">
      <span className={`at-c-${frame.persona}`}>›</span> {text}
      {live && <Caret />}
    </div>
  ),
  cmd: ({ frame, text, live }) => (
    <div className="at-line at-cmd">
      {prompt(frame)} {text}
      {live && <Caret />}
    </div>
  ),
  out: ({ frame, text }) => (
    <div className={`at-line at-out at-t-${frame.step.kind === 'out' ? frame.step.tone : 'plain'}`}>
      {text}
    </div>
  ),
  pause: () => null,
};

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
const speaker = (step: Step) => ('persona' in step ? `${personas[step.persona].label}: ` : '');
const transcript = (scene: AgentScene) =>
  scene.steps
    .flatMap(step => ('text' in step ? [`${prefix[step.kind]}${speaker(step)}${step.text}`] : []))
    .join('\n');

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function usePlayer(scenes: AgentScene[]) {
  const [index, setIndex] = useState(0);
  const scene = scenes.at(index % scenes.length);
  const frames = useMemo(() => (scene ? compile(scene) : []), [scene]);
  const [cursor, setCursor] = useState<Cursor>(() => finished(frames));
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (reducedMotion()) return;
    setCursor(START);
    setPlaying(true);
  }, []);

  useEffect(() => {
    if (!playing) return;
    const tick = advance(frames, cursor);
    const timer = window.setTimeout(() => {
      if (tick.next === null) {
        setIndex(i => (i + 1) % scenes.length);
        setCursor(START);
      } else {
        setCursor(tick.next);
      }
    }, tick.wait);
    return () => window.clearTimeout(timer);
  }, [playing, cursor, frames, scenes.length]);

  const replay = () => {
    setCursor(START);
    setPlaying(true);
  };
  const toggle = () => setPlaying(p => !p);
  return { index, scene, frames, cursor, playing, replay, toggle };
}

export function AgentTerminal({ scenes }: { scenes: AgentScene[] }) {
  const { index, scene, frames, cursor, playing, replay, toggle } = usePlayer(scenes);
  if (!scene) return null;
  const rows = rowsAt(frames, cursor);
  const active = rows.at(-1)?.frame.persona ?? 'orchestrator';
  const done = cursor.at >= frames.length;
  const progress = frames.length > 0 ? cursor.at / frames.length : 1;

  return (
    <figure className="at" aria-label={`Animated agent terminal: ${scene.title}`}>
      <TerminalBar
        scene={scene}
        active={active}
        playing={playing}
        done={done}
        onToggle={toggle}
        onReplay={replay}
      />
      <TerminalBody rows={rows} scene={index} active={active} done={done} follow={playing} />
      <div className="at-progress" aria-hidden="true">
        <span style={{ width: `${Math.min(progress, 1) * 100}%` }} />
      </div>
      <pre className="sr-only">{transcript(scene)}</pre>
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
            <Fragment key={row.at}>{render[row.frame.step.kind](row)}</Fragment>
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
  playing: boolean;
  done: boolean;
  onToggle: () => void;
  onReplay: () => void;
}

function TerminalBar({ scene, active, playing, done, onToggle, onReplay }: BarProps) {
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
        {Object.entries(personas).map(([id, p]) => (
          <span key={id} className={`at-chip at-c-${id}${id === active ? ' on' : ''}`}>
            {p.glyph} {p.label}
          </span>
        ))}
      </span>
      <span className="at-controls">
        <button
          type="button"
          onClick={onToggle}
          aria-pressed={playing}
          aria-label={playing ? 'Pause animation' : 'Play animation'}
          disabled={done && !playing}
        >
          {playing ? '❚❚' : '▶'}
        </button>
        <button type="button" onClick={onReplay} aria-label="Replay from the start">
          ↺
        </button>
      </span>
    </div>
  );
}

function Caption({ scene }: { scene: AgentScene }) {
  return (
    <figcaption className="at-caption">
      {scene.source} PRs:{' '}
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
