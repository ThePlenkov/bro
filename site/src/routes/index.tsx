import { createFileRoute } from '@tanstack/react-router';
import { CaseGallery } from '../components/CaseGallery';
import { Dogfood } from '../components/Dogfood';
import { ScenarioSteps } from '../components/ScenarioSteps';
import { products } from '../components/SiteNav';
import { groups } from '../scenes/index.ts';
import css from '../styles.css?url';

export const Route = createFileRoute('/')({
  head: () => ({ links: [{ rel: 'stylesheet', href: css }] }),
  component: Home,
});

function Home() {
  const base = import.meta.env.BASE_URL;
  return (
    <main className="toolkit-page">
      <AgentHero base={base} />
      <Scenario />
      <section className="product-section" id="products">
        <div className="section-heading">
          <h2>Ways in.</h2>
          <span>Use what you need. Leave the rest.</span>
        </div>
        <div className="product-grid">
          {products.map(product => (
            <a className="product-card" href={`${base}${product.path}`} key={product.path}>
              <span className="kicker">{product.tag}</span>
              <h3>
                {product.name}
                <span aria-hidden="true">↗</span>
              </h3>
              <p>{product.description}</p>
              <span className="card-link">Explore the product →</span>
            </a>
          ))}
        </div>
      </section>
      <section className="marketplace-strip">
        <div>
          <p className="kicker">connect, don't rebuild</p>
          <h2>Your stack belongs here.</h2>
          <p>
            Tasks, reviews, agents, judges, telemetry. Connectors at the edge. Capabilities on the
            core.
          </p>
        </div>
        <a href={`${base}marketplace`}>Browse marketplace →</a>
      </section>
      <Dogfood />
      <footer className="product-foot">
        <span>bro doesn't fix your code. It makes 'fixed' verifiable.</span>
        <a href={`${base}docs`}>Read the docs →</a>
      </footer>
    </main>
  );
}

// First viewport: the product pitch comes first; the agent terminal demonstrates it below.
function AgentHero({ base }: { base: string }) {
  return (
    <section className="agent-hero" aria-labelledby="hero-title">
      <div className="hero-pitch">
        <h1 id="hero-title">
          A toolkit for <em>agent workflows.</em>
        </h1>
        <p className="lede">
          bro keeps the books your agent can't: a deterministic PR gate, a review-debt ledger that
          survives the merge, session goals that survive compaction. Your agents, your task store,
          your review host — connectors at the edge, bookkeeping at the core.
        </p>
        <div className="hero-actions">
          <a className="button-primary" href={`${base}cli`}>
            Start with the CLI →
          </a>
          <a href={`${base}marketplace`}>Explore the marketplace ↗</a>
        </div>
      </div>
      <p className="kicker">
        <span className="live-dot" /> replay · real bro runs · dramatized agents
      </p>
      <CaseGallery groups={groups} />
    </section>
  );
}

function Scenario() {
  return (
    <section className="product-section" id="scenario">
      <div className="section-heading">
        <h2>End-to-end scenario (no fleet/model gateway required)</h2>
        <span>task → agent → PR → gate → debt</span>
      </div>
      <p className="hub-intro">
        <strong>ICP:</strong> maintainers and small teams with existing agents, a task store, and
        PR/CI. <strong>JTBD:</strong> deterministic lifecycle closure —{' '}
        <code>task → agent → PR → gate → debt</code>. <strong>Wedge:</strong> portable{' '}
        <code>task → agent → PR → gate → debt</code> contract. Start with the review gate and debt
        ledger — no fleet, no model-gateway required. Orchestration (fleet/convoy/loop) is optional
        and progressive, not a replacement runtime.
      </p>
      <ScenarioSteps />
    </section>
  );
}
