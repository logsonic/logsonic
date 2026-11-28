import { createContext, memo, useContext, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

import type { StepView } from '@/lib/agent-view';

import { matchEvidence, type EvidenceIndex } from '@/lib/agent-evidence';

/**
 * Markdown for agent prose. Raw HTML is skipped and images become their alt
 * text. Inline code that names something the turn's tools saw becomes an
 * evidence button that searches the table for it; other code stays plain.
 */

type Evidence = { index: EvidenceIndex; show: (view: StepView) => void } | null;

const EvidenceContext = createContext<Evidence>(null);
const InPre = createContext(false);

const textOf = (children: ReactNode): string | null => {
  if (typeof children === 'string') return children;
  if (Array.isArray(children) && children.every((child) => typeof child === 'string')) {
    return children.join('');
  }
  return null;
};

function Code({ children, className }: { children?: ReactNode; className?: string }) {
  const inPre = useContext(InPre);
  const evidence = useContext(EvidenceContext);
  const text = textOf(children);
  if (inPre || !evidence || text === null) return <code className={className}>{children}</code>;
  const target = matchEvidence(text, evidence.index);
  if (!target) return <code className={className}>{children}</code>;
  const title =
    target.kind === 'time'
      ? `Show the table around ${text}`
      : `Search the table for ${text} in this answer's time range`;
  return (
    <button
      type="button"
      className={`ls-evidence is-${target.kind}`}
      title={title}
      aria-label={title}
      onClick={() => evidence.show(target.view)}
    >
      <code>{text}</code>
    </button>
  );
}

const components: Components = {
  img: ({ alt }) => <span>{alt || ''}</span>,
  a: ({ children, href, title }) => (
    <a href={href} title={title} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  ),
  pre: ({ children }) => (
    <InPre.Provider value>
      <pre>{children}</pre>
    </InPre.Provider>
  ),
  code: ({ children, className }) => <Code className={className}>{children}</Code>,
  table: ({ children }) => (
    <div className="ls-agent-md-table">
      <table>{children}</table>
    </div>
  ),
};

export const AgentMarkdown = memo(function AgentMarkdown({
  text,
  evidence = null,
}: {
  text: string;
  evidence?: Evidence;
}) {
  return (
    <div className="ls-agent-md">
      <EvidenceContext.Provider value={evidence}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={components}>
          {text}
        </ReactMarkdown>
      </EvidenceContext.Provider>
    </div>
  );
});
