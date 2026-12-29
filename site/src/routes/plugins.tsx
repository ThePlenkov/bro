import { createFileRoute } from '@tanstack/react-router';
import { ProductPage } from '../components/ProductPage';
import { Install } from '../components/Install';
import css from '../styles.css?url';

export const Route = createFileRoute('/plugins')({
  head: () => ({
    meta: [{ title: 'bro agent plugins — one vision, host-native packages' }],
    links: [{ rel: 'stylesheet', href: css }],
  }),
  component: Plugins,
});

function Plugins() {
  return (
    <ProductPage
      eyebrow="03 / bro agent plugins"
      title="One vision. Host-native packages."
      intro="The same bookkeeping core, orchestration engine, and self-correction machinery — packaged as hooks plus skills where the host has them, server/TUI/RPC or mode bridges where it has those instead."
    >
      <div className="feature-grid">
        <section className="feature-section">
          <h2>Bring the client you already use.</h2>
          <p>
            Claude Code, Codex, Cursor, Devin, Herdr, OpenCode, Kilo, OMP and pi. Manifest hosts
            wire the shared skills tree (mixed today, migrating toward instruction programs) plus lifecycle hooks; native hosts load
            in-process modules, tools, boards, or mode bridges. herdr is different again: a
            pull-only orchestration channel for workspaces and panes.
          </p>
          <a href={`${import.meta.env.BASE_URL}cli`}>Installation options →</a>
        </section>
        <section className="feature-section">
          <h2>Agent plugins ≠ CLI extensions.</h2>
          <p>
            Agent plugins install bro into a client. CLI extensions add commands through{' '}
            <code>definePlugin</code>. Connectors bind external systems behind facades. Same core,
            distinct seams.
          </p>
          <a href={`${import.meta.env.BASE_URL}docs/plugins`}>Packaging and extension contract →</a>
        </section>
        <section className="feature-section">
          <h2>Claude Code, on top of other agents.</h2>
          <p>
            A separate plugin for using Claude Code as a CLI client over another configured agent or
            ACP/provider preset. Keep Claude Code as the client while that configured execution
            surface does the work. It is a separate plugin from the bro host adapter above.
          </p>
          <a href="https://github.com/ThePlenkov/bro/blob/main/specs/bro-0ykhg.6.md">
            Read the design →
          </a>
        </section>
      </div>
      <section className="install-section">
        <h2>Pick the host. Keep the same books.</h2>
        <Install />
      </section>
    </ProductPage>
  );
}
