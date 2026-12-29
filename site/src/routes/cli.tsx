import { createFileRoute } from '@tanstack/react-router';
import { Install } from '../components/Install';
import { ScenarioSteps } from '../components/ScenarioSteps';
import { Terminal } from '../components/Terminal';
import css from '../styles.css?url';

export const Route = createFileRoute('/cli')({
  head: () => ({
    meta: [{ title: 'bro CLI — bookkeeping, orchestration, and self-correction' }],
    links: [{ rel: 'stylesheet', href: css }],
  }),
  component: Home,
});

const GITHUB = 'https://github.com/ThePlenkov/bro';
const BASE_URL = import.meta.env.BASE_URL;
const DOCS = `${BASE_URL}docs`;

const pieces = [
  {
    name: 'cli',
    what: 'bro',
    gloss: 'the mechanics your prompts kept forgetting. one command, one verdict.',
  },
  {
    name: 'plugins',
    what: 'every host',
    gloss:
      'Claude, Codex, Cursor, Devin, Herdr, OpenCode, Kilo, OMP, pi — each host gets the surface it can actually run.',
  },
  {
    name: 'hooks',
    what: 'the lifecycle',
    gloss: 'rehydrate on start, nudge on prompt, gate the stop. always fail-open.',
  },
  {
    name: 'skills',
    what: 'the policy',
    gloss:
      'shared skills in migration: some chain bro, scripts, and judgment; distillation from repeated work is the direction.',
  },
  {
    name: 'connectors',
    what: 'your systems',
    gloss:
      'tasks (Jira, Linear), reviews (GitHub, GitLab), agents (Devin), judge, tools (MCP), telemetry (OTel), providers.',
  },
];

function Home() {
  return (
    <>
      <main>
        <CliHero />
        <section className="demo">
          <Terminal />
          <p className="caption">real commands, dramatized agents.</p>
        </section>
        <EntryPoint />
        <Scenario />
        <OptionalOrchestration />
        <Dogfood />
        <InstallSection />
      </main>
      <footer className="foot">
        <p>bro doesn't fix your code. It makes 'fixed' verifiable.</p>
        <p className="links">
          <a href={DOCS}>docs</a> · <a href={`${BASE_URL}debt`}>debt</a> ·{' '}
          <a href={GITHUB}>github</a> · <a href="https://www.npmjs.com/package/@broject/bro">npm</a>{' '}
          · MIT
        </p>
      </footer>
    </>
  );
}

function CliHero() {
  return (
    <section className="hero">
      <p className="kicker">bro CLI / prompt engineering peaked at "bro, wtf"</p>
      <h1>
        Deterministic lifecycle closure.
        <br />
        <span style={{ fontSize: '0.8em' }}>task → agent → PR → gate → debt</span>
      </h1>
      <p className="lede">
        <strong>ICP:</strong> maintainers and small teams with existing agents, a task store, and
        PR/CI. <strong>JTBD:</strong> deterministic lifecycle closure —{' '}
        <code>task → agent → PR → gate → debt</code>. <strong>Entry point:</strong> the review gate
        and debt ledger — no fleet, no model-gateway required. <strong>Shape:</strong> today a broad
        grouped CLI plus plugins, config, host adapters, and a mixed skill tree. Direction: a
        limited facade core, an unbounded plugin marketplace, and instruction-program skills —
        migration in progress, not completed. <em>Done is a verdict, not a vibe.</em>
      </p>
      <p>
        Continue with the <a href={`${DOCS}/commands/spec`}>spec verbs</a>,{' '}
        <a href={`${DOCS}/commands/mesh`}>mesh transport and inbox</a>,{' '}
        <a href={`${DOCS}/commands/clients`}>delegate and daemon clients</a>, and{' '}
        <a href={`${DOCS}/commands/supervision`}>drive/watch pulses</a>.
      </p>
    </section>
  );
}

function EntryPoint() {
  return (
    <section className="self">
      <h2>The way in: gate + debt</h2>
      <p>
        One read, one verdict: <code>threads=0 ci=0 reviewers=0 sast=0</code> — that's what "ready
        to merge" means when bro says it. And merged still isn't done: reviewers' leftovers land in
        a public ledger instead of rotting in closed tabs. bro sweeps its own merged PRs —{' '}
        <a href={`${BASE_URL}debt`}>the debt ledger is live</a>. Start here with existing agents, a
        task store, and PR/CI — no fleet, no model-gateway configuration required. This is the entry
        point, not the boundary: the same core carries orchestration and self-correction when you
        need them.
      </p>
    </section>
  );
}

function Scenario() {
  return (
    <section className="self">
      <h2>End-to-end scenario (no fleet/model gateway required)</h2>
      <ScenarioSteps />
    </section>
  );
}

function OptionalOrchestration() {
  return (
    <section className="how">
      <h2>And when one agent isn't enough</h2>
      <ol className="pieces">
        {pieces.map(p => (
          <li key={p.name}>
            <span className="piece-name">{p.name}</span>
            <span className="piece-what">{p.what}</span>
            <p>{p.gloss}</p>
          </li>
        ))}
      </ol>
      <p>
        Orchestration is part of bro, not a replacement runtime you must adopt on day one. Your
        agent keeps its own session; bro's hooks rehydrate state at lifecycle boundaries and
        stop-gates fire at most once per aspect before demoting to hints. When you do want many
        agents, one facade spawns them — native processes, tmux panes, Gas City, ACP providers —
        under a fleet cap, and they reach you through a mailbox, not a wait loop. Long waits go to a
        background shell — <code>bro review act wait</code>, <code>bro review watch</code> — not
        even a subagent: zero tokens while the gate settles, and your agent keeps working.{' '}
        <strong>Gates, not loops.</strong>
      </p>
    </section>
  );
}

function InstallSection() {
  return (
    <section className="install-section">
      <h2>Pick your client — same books, host-native wiring.</h2>
      <Install />
    </section>
  );
}

function Dogfood() {
  return (
    <section className="not">
      <h2>bro writes bro</h2>
      <p>
        Agents claim beads, ship through the act gate, sweep their own review debt, and turn retros
        into the next beads — repeated chains of commands and scripts are the raw material for the
        distilled skills and facade direction. This site, the CLI, and most of the merged PRs were
        built that way.
      </p>
      <p>
        The whole vocabulary — <code>bead</code>, <code>mol</code>, <code>convoy</code>,{' '}
        <code>act</code>, <code>drill</code>, <code>wtf</code> — lives in the{' '}
        <a href={`${DOCS}/glossary`}>glossary</a>, not on a landing page that rots against the CLI.
      </p>
    </section>
  );
}
