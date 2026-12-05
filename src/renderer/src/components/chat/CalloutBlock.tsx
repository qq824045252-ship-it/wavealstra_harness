import { lazy, Suspense } from "react";
import ChatCalloutFrame from "./ChatCalloutFrame";

const ChatMarkdown = lazy(() => import("./ChatMarkdown"));

interface Props {
  variant: "warning" | "info";
  title?: string;
  text: string;
}

export default function CalloutBlock({ variant, title, text }: Props): React.JSX.Element {
  return (
    <ChatCalloutFrame variant={variant} title={title}>
      <Suspense fallback={<div className="md md-chat">{text}</div>}>
        <ChatMarkdown text={text} streaming={false} />
      </Suspense>
    </ChatCalloutFrame>
  );
}
