import {
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { AgentScene, CaseGroup } from '../scenes/model.ts';
import { AgentTerminal, type Player, StaticTerminal, usePlayer } from './AgentTerminal';

// The hero's case gallery: a sidebar of capability groups beside the agent
// terminal. Mechanisms (commands and hooks) can share a capability group.
// The tabs are anchors: without JS each one jumps to its case — the first is
// server-rendered in the terminal, the rest render as static transcripts in
// noscript, each at #case-{id}. With JS the tablists go live (roving
// tabindex, arrows / Home / End across every group) and drive one shared
// player. The sidebar scrolls on its own and follows the playing case.

const caseId = (scene: AgentScene) => `case-${scene.id}`;
const tabId = (scene: AgentScene) => `case-tab-${scene.id}`;
const groupId = (group: CaseGroup) => `case-group-${group.id}`;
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
  return { live, pick, onKeyDown, tabRef, pickTab, tabs };
}

// Keep the playing case in view inside the sidebar's own scroll box — never
// scrolls the page (scrollIntoView would). The box scrolls vertically beside
// the terminal and horizontally as a chip row on narrow screens, so both
// axes follow: an axis already showing the tab is left alone.
const centered = (start: number, size: number, scroll: number, view: number): number | null =>
  start >= scroll && start + size <= scroll + view ? null : Math.max(0, start - (view - size) / 2);

function useFollowTab(
  nav: RefObject<HTMLElement | null>,
  tabs: RefObject<Map<number, HTMLAnchorElement>>,
  index: number
) {
  useEffect(() => {
    const box = nav.current;
    const tab = tabs.current.get(index);
    if (!box || !tab) return;
    const top = centered(tab.offsetTop, tab.offsetHeight, box.scrollTop, box.clientHeight);
    if (top !== null) box.scrollTop = top;
    const left = centered(tab.offsetLeft, tab.offsetWidth, box.scrollLeft, box.clientWidth);
    if (left !== null) box.scrollLeft = left;
  }, [nav, tabs, index]);
}

interface GroupProps {
  group: CaseGroup;
  first: number;
  selected: number;
  live: boolean;
  tabRef: (at: number) => (el: HTMLAnchorElement | null) => void;
  pickTab: (at: number) => () => void;
  onKeyDown: (event: KeyboardEvent) => void;
}

function CaseGroupTabs({ group, first, selected, live, tabRef, pickTab, onKeyDown }: GroupProps) {
  return (
    <div className="at-group">
      <div className="at-group-label" id={groupId(group)}>
        {group.label}
      </div>
      <div className="at-group-blurb">{group.blurb}</div>
      <div
        role="tablist"
        aria-orientation="vertical"
        aria-labelledby={groupId(group)}
        className="at-tabs"
      >
        {group.scenes.map((scene, i) => (
          <CaseTab
            key={scene.id}
            scene={scene}
            selected={first + i === selected}
            live={live}
            tabRef={tabRef(first + i)}
            onPick={pickTab(first + i)}
            onKeyDown={onKeyDown}
          />
        ))}
      </div>
    </div>
  );
}

/** Each group's offset into the flat scene list. */
const offsets = (groups: CaseGroup[]): number[] =>
  groups.map((_, g) => groups.slice(0, g).reduce((n, group) => n + group.scenes.length, 0));

export function CaseGallery({ groups }: { groups: CaseGroup[] }) {
  const scenes = useMemo(() => groups.flatMap(group => group.scenes), [groups]);
  const player = usePlayer(scenes);
  const { live, pickTab, onKeyDown, tabRef, tabs } = useCaseTabs(scenes, player);
  const nav = useRef<HTMLElement>(null);
  const gallery = useRef<HTMLDivElement>(null);
  const [fallbackFullscreen, setFallbackFullscreen] = useState(false);
  useFollowTab(nav, tabs, player.index);
  const current = player.scene;
  const firsts = offsets(groups);
  return (
    <div
      ref={gallery}
      className={`at-gallery${fallbackFullscreen ? ' at-fullscreen-fallback' : ''}`}
    >
      <nav className="at-cases" aria-label="Cases" ref={nav}>
        {groups.map((group, g) => (
          <CaseGroupTabs
            key={group.id}
            group={group}
            first={firsts[g] ?? 0}
            selected={player.index}
            live={live}
            tabRef={tabRef}
            pickTab={pickTab}
            onKeyDown={onKeyDown}
          />
        ))}
      </nav>
      <div
        className="at-panel"
        id={PANEL}
        role="tabpanel"
        aria-labelledby={current ? tabId(current) : undefined}
      >
        <AgentTerminal
          player={player}
          id={current ? caseId(current) : undefined}
          fullscreenTarget={gallery}
          onFallbackFullscreenChange={setFallbackFullscreen}
        />
        <noscript>
          {scenes.slice(1).map(scene => (
            <StaticTerminal key={scene.id} scene={scene} id={caseId(scene)} />
          ))}
        </noscript>
      </div>
    </div>
  );
}
