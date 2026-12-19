import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { getDocument, PDFWorker, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

export default function PdfPreview({ bytes }: { bytes: Uint8Array }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [failed, setFailed] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let active = true;
    setFailed(false);
    setPage(1);
    setPdf(undefined);
    const port = new Worker(workerUrl, { type: "module" });
    const worker = PDFWorker.create({ port });
    const task = getDocument({
      data: Uint8Array.from(bytes), worker, maxImageSize: 8000000,
      useWasm: false, useWorkerFetch: false, enableXfa: false,
    });
    port.onerror = () => { if (active) setFailed(true); };
    void task.promise.then(doc => { if (active) setPdf(doc); })
      .catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      void task.destroy().catch(() => {}).finally(() => { worker.destroy(); port.terminate(); });
    };
  }, [bytes]);
  useEffect(() => {
    if (!pdf || !canvas.current) return;
    const el = canvas.current;
    let active = true;
    let rendering: RenderTask | undefined;
    void pdf.getPage(page).then(async item => {
      if (!active) return;
      const { width, height } = item.getViewport({ scale: 1 });
      const scale = Math.min(1000 / width, 3200 / height, 4);
      const viewport = item.getViewport({ scale });
      el.width = Math.ceil(viewport.width);
      el.height = Math.ceil(viewport.height);
      rendering = item.render({ canvas: el, viewport });
      await rendering.promise;
      item.cleanup();
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; rendering?.cancel(); };
  }, [pdf, page]);
  if (failed) return <small role="status">无法显示 PDF，请检查文件是否损坏或需要密码。</small>;
  if (!pdf) return <small role="status">正在加载 PDF…</small>;
  return <>
    <div className="file-toolbar">
      <button type="button" aria-label="上一页" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft size={15} /></button>
      <span>{page} / {pdf.numPages}</span>
      <button type="button" aria-label="下一页" disabled={page >= pdf.numPages} onClick={() => setPage(page + 1)}><ChevronRight size={15} /></button>
    </div>
    <canvas ref={canvas} role="img" aria-label={"PDF 第 " + page + " 页"} />
  </>;
}
