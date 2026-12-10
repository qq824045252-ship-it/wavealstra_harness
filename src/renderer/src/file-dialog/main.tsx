import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { FileDialogState } from "@shared/file-dialog";
import { errorText, Picker } from "./Picker";
import { fileDialogApi } from "./api";
import "../styles/global.css";
import "./file-dialog.css";

function App(): React.JSX.Element {
  const [state, setState] = useState<FileDialogState>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void fileDialogApi().start().then((initial) => {
      if (!active) return;
      document.documentElement.dataset.theme = initial.theme;
      setState(initial);
    }).catch((cause) => { if (active) setError(errorText(cause)); });
    return () => { active = false; };
  }, []);
  if (state) return <Picker initial={state} />;
  return <div className="file-dialog-start" role={error ? "alert" : "status"}>
    <p>{error || "正在打开文件对话框…"}</p>
    <button type="button" className="btn" onClick={() => fileDialogApi().cancel()}>取消</button>
  </div>;
}

createRoot(document.getElementById("root")!).render(<App />);
