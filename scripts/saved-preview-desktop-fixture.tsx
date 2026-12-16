import { createRoot } from 'react-dom/client';
import { SavedFileCards } from '../src/renderer/src/components/artifact/SavedFileCards';
import type { SavedFile } from '../src/renderer/src/components/artifact/savedFileIdentity';
import BrowserView from '../src/renderer/src/components/artifact/BrowserView';
import { useAppStore } from '../src/renderer/src/store/appStore';
import '../src/renderer/src/styles/global.css';
import '../src/renderer/src/styles/markdown.css';
import '../src/renderer/src/components/artifact/SavedFileCards.css';
const root = createRoot(document.getElementById('root')!);
function Fixture({ files }: { files: SavedFile[] }) {
  const browser = useAppStore(state => state.panelMode === 'browser' && state.panelOpen);
  return <div style={{padding:24,maxWidth:1000,margin:'auto'}}><h1>保存版本成果</h1><SavedFileCards files={files}/>
    <textarea aria-label="草稿" defaultValue="保留这段草稿"/>{browser && <BrowserView />}</div>;
}
Object.assign(window, { savedPreviewFixture: { render(files: SavedFile[]) {
 root.render(<Fixture files={files} />);
} } });
