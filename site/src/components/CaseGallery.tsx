import { type KeyboardEvent, type MouseEvent, useEffect, useRef, useState } from 'react';
import type { AgentScene } from '../scenes/model.ts';
import { AgentTerminal, type Player, StaticTerminal, usePlayer } from './AgentTerminal';

// The hero's case gallery: a sidebar of cases beside the agent terminal.
// The tabs are anchors: without JS each one jumps to its case — the first is
// server-rendered in the terminal, the rest render as static transcripts in
// <noscript>, each at #case-<id>. With JS the tablist goes live (roving
// tabindex, arrows / Home / End) and drives one shared player.

const caseId = (scene: AgentScene) => `case-${scene.id}`;
const tabId = (scene: AgentScene) => `case-tab-${scene.id}`;
const PANEL = 'case-panel';

// key → the tab it moves to (automatic activation: moving selects)
const keyMoves = new Map<string, (at: number, count: number) => number>([
  ['ArrowDown', (at, count) => (at + 1) % count],
  ['ArrowRight', (at, count) => (at + 1) % count],
  ['ArrowUp', (at, count) => (at - 1 + count) % count],
  ['ArrowLeft', (at, count) => (at - 1 + count) % count],
  ['Home', () => 0],
  ['End', (_, count) => count - 1],
]);

// a modified click (new tab, new window) keeps its native anchor meaning
const isPlainClick = (event: MouseEvent) =>
  event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey);

interface TabProps {
  scene: AgentScene;
  selected: boolean;
  live: boolean;
  tabRef: (el: HTMLAnchorElement | null) => void;
  onPick: () => void;
  onKeyDown: (event: KeyboardEvent) => void;
}

function CaseTab({ scene, selected, live, tabRef, onPick, onKeyDown }: TabProps) {
  const onClick = (event: MouseEvent) => {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onPick();
  };
  return (
    <a
      ref={tabRef}
      id={tabId(scene)}
      href={`#${caseId(scene)}`}
      className={`at-tab${selected ? ' on' : ''}`}
      role="tab"
      aria-selected={selected}
      aria-controls={PANEL}
      tabIndex={live && !selected ? -1 : undefined}
      onClick={onClick}
      onKeyDown={onKeyDown}
    >
      <span className="at-tab-label">{scene.label}</span>
      <span className="at-tab-blurb">{scene.blurb}</span>
    </a>
  );
}

// Tab behaviour: picking a case (click or key) selects it, pins it, and
// records it in the URL hash; arrow keys also move focus.
function useCaseTabs(scenes: AgentScene[], player: Player) {
  const tabs = useRef(new Map<number, HTMLAnchorElement>());
  // false on the server and the first client render (every anchor stays
  // tabbable without JS); true once the roving tabindex is live
  const [live, setLive] = useState(false);
  useEffect(() => {
    setLive(true);
  }, []);

  const pick = (at: number) => {
    const scene = scenes.at(at);
    if (!scene) return;
    player.select(at);
    window.history.replaceState(null, '', `#${caseId(scene)}`);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!keyMoves.has(event.key)) return;
    const move = keyMoves.get(event.key);
    if (!move) return;
    event.preventDefault();
    const at = move(player.index, scenes.length);
    pick(at);
    tabs.current.get(at)?.focus();
  };
  const tabRef = (at: number) => (el: HTMLAnchorElement | null) => {
    if (el) tabs.current.set(at, el);
    else tabs.current.delete(at);
  };
  const pickTab = (at: number) => () => {
    pick(at);
  };
  return { live, pick, onKeyDown, tabRef, pickTab };
}

export function CaseGallery({ scenes }: { scenes: AgentScene[] }) {
  const player = usePlayer(scenes);
  const { live, pickTab, onKeyDown, tabRef } = useCaseTabs(scenes, player);
  const current = player.scene;
  return (
    <div className="at-gallery">
      <nav className="at-cases" aria-label="Cases">
        <div role="tablist" aria-orientation="vertical" aria-label="bro cases" className="at-tabs">
          {scenes.map((scene, at) => (
            <CaseTab
              key={scene.id}
              scene={scene}
              selected={at === player.index}
              live={live}
              tabRef={tabRef(at)}
              onPick={pickTab(at)}
              onKeyDown={onKeyDown}
            />
          ))}
        </div>
      </nav>
      <div
        className="at-panel"
        id={PANEL}
        role="tabpanel"
        aria-labelledby={current ? tabId(current) : undefined}
      >
        <AgentTerminal player={player} id={current ? caseId(current) : undefined} />
        <noscript>
          {scenes.slice(1).map(scene => (
            <StaticTerminal key={scene.id} scene={scene} id={caseId(scene)} />
          ))}
        </noscript>
      </div>
    </div>
  );
}
