import React, { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';

function CodeBlock({ className, children }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);
  const language = (className || '').replace('language-', '') || 'code';
  const codeText = String(children).replace(/\n$/, '');

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(codeText);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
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
  const re = /<think>([\s\S]*?)(<\/think>|$)/gi;
  const parts = [];
  let match;
  while ((match = re.exec(rawText)) !== null) {
    if (match[1].trim()) parts.push(match[1].trim());
  }
  if (parts.length === 0) {
    return { thinking: '', answer: rawText };
  }
  const thinking = parts.join('\n\n');
  const answer = rawText.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').trim();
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
          pre({ children }) {
            const child = React.Children.toArray(children)[0];
            if (React.isValidElement(child) && child.props) {
              return (
                <CodeBlock className={child.props.className}>
                  {child.props.children}
                </CodeBlock>
              );
            }
            return <pre className="code-block-pre">{children}</pre>;
          },
          code({ className, children, ...props }) {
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
