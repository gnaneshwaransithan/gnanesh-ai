import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';

function CodeBlock({ className, children }) {
  const [copied, setCopied] = useState(false);
  const language = (className || '').replace('language-', '') || 'code';
  const codeText = String(children).replace(/\n$/, '');

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(codeText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="code-block-wrap">
      <div className="code-block-header">
        <span>{language}</span>
        <button type="button" className="btn-ghost" onClick={handleCopy} title="Copy code">
          {copied ? <Check size={13} color="#22C55E" /> : <Copy size={13} />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="code-block-pre">
        <code>{codeText}</code>
      </pre>
    </div>
  );
}

/**
 * Separates Qwen3 <think>...</think> reasoning blocks from the visible answer.
 */
function splitThinking(rawText = '') {
  const thinkMatch = rawText.match(/<think>([\s\S]*?)(<\/think>|$)/i);
  if (!thinkMatch) {
    return { thinking: '', answer: rawText };
  }
  const thinking = thinkMatch[1].trim();
  const answer = rawText.replace(/<think>[\s\S]*?(<\/think>|$)/i, '').trim();
  return { thinking, answer };
}

const MarkdownRenderer = React.memo(function MarkdownRenderer({ content }) {
  const { thinking, answer } = splitThinking(content);

  return (
    <div className="markdown-body">
      {thinking && (
        <details className="think-box">
          <summary className="think-summary">AI Reasoning</summary>
          <div className="think-content">{thinking}</div>
        </details>
      )}
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          code({ inline, className, children, ...props }) {
            const text = String(children);
            const isBlock = !inline && (className || text.includes('\n'));
            if (isBlock) {
              return <CodeBlock className={className}>{children}</CodeBlock>;
            }
            return (
              <code className={className} {...props}>
                {children}
              </code>
            );
          },
        }}
      >
        {answer || (thinking ? '_Thinking..._' : '')}
      </ReactMarkdown>
    </div>
  );
});

export default MarkdownRenderer;
