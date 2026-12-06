import ReactMarkdown from "react-markdown";

const allowedElements = [
  "p",
  "br",
  "strong",
  "em",
  "a",
  "code",
  "pre",
  "ul",
  "ol",
  "li",
  "blockquote",
];

export function SafeMarkdown({
  body,
  testId,
}: {
  body: string;
  testId?: string;
}) {
  return (
    <div className="markdown-body" data-testid={testId}>
      <ReactMarkdown
        allowedElements={allowedElements}
        skipHtml
        urlTransform={(url) => (/^https:\/\//i.test(url) ? url : "")}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="nofollow noreferrer noopener">
              {children}
            </a>
          ),
        }}
      >
        {body}
      </ReactMarkdown>
    </div>
  );
}
