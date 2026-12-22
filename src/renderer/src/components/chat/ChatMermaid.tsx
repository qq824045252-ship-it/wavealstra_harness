import { useEffect, useState } from "react";
import { isChatMermaid, renderMermaidImage } from "@/lib/mermaidImage";
import ChatReadingDialog from "./ChatReadingDialog";

export default function ChatMermaid({ code, loading }: { code: string; loading?: boolean }) {
  const [rendered, setRendered] = useState<{ code: string; url?: string }>();
  const [undecodable, setUndecodable] = useState(false);
  const [reading, setReading] = useState(false);
  const supported = !loading && isChatMermaid(code);
  useEffect(() => {
    setUndecodable(false);
    if (!supported) return;
    let current = true;
    void renderMermaidImage(code).then(url => { if (current) setRendered({ code, url }); },
      () => { if (current) setRendered({ code }); });
    return () => { current = false; };
  }, [supported, code]);
  const url = supported && rendered?.code === code ? rendered.url : undefined;
  const pending = supported && rendered?.code !== code;
  if (!url || undecodable) return <div className="md-pre"><span className="md-pre-lang">{pending ? "mermaid · 渲染中…" : "mermaid"}</span>
    <pre><code>{code}</code></pre>
  </div>;
  return <figure className="chat-mermaid">
    <img src={url} alt="Mermaid 图" role="button" tabIndex={0} style={{ cursor: "zoom-in" }}
      onClick={() => setReading(true)}
      onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setReading(true); } }}
      onError={() => setUndecodable(true)} />
    <details><summary>查看图示源码</summary><pre><code>{code}</code></pre></details>
    {reading && <ChatReadingDialog title="Mermaid 图" onClose={() => setReading(false)}>
      <img className="chat-gallery-image" src={url} alt="Mermaid 图" />
    </ChatReadingDialog>}
  </figure>;
}
