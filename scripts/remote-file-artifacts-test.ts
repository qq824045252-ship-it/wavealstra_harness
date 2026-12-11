import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ArtifactDescriptor } from '../src/shared/artifact-types';
import {
  REMOTE_FILE_MAX_BYTES,
  type RemoteTaskHistory,
} from '../shared/src/remote-contract';
import {
  RemoteFileError,
  RemoteFileService,
  buildContentDisposition,
  inferRemoteFileMimeType,
} from '../src/main/remote/RemoteFileService';
import type { RemoteArtifactReader } from '../src/main/remote/RemoteImageService';

async function main() {
const root = mkdtempSync(join(tmpdir(), 'mybuddy-remote-file-test-'));

try {
  const taskDir = join(root, 'task-1');
  const outsideDir = join(root, 'outside');
  mkdirSync(taskDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const pdfPath = join(taskDir, '测试报告.pdf');
  const docxPath = join(taskDir, 'plan.docx');
  const svgPath = join(taskDir, 'diagram.svg');
  const pngPath = join(taskDir, 'chart.png');
  const hugePath = join(taskDir, 'huge.bin');
  const secretPath = join(outsideDir, 'secret.txt');
  const symlinkPath = join(taskDir, 'escape.txt');

  writeFileSync(pdfPath, Buffer.from('%PDF-1.4\nhello world\n'));
  writeFileSync(docxPath, Buffer.from('PK\x03\x04fake-docx'));
  writeFileSync(svgPath, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
  writeFileSync(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  writeFileSync(secretPath, 'top-secret');
  symlinkSync(secretPath, symlinkPath);
  writeFileSync(hugePath, '');
  truncateSync(hugePath, REMOTE_FILE_MAX_BYTES + 1);

  const descriptors: ArtifactDescriptor[] = [
    {
      id: 'art-pdf',
      taskId: 't1',
      kind: 'pdf',
      version: 2,
      title: '测试报告.pdf',
      source: { type: 'workspace-file', entryFile: pdfPath, rootDir: taskDir },
      capabilities: {},
      createdAt: 1_500,
      createdByMessageId: 'a1',
      createdByToolCallId: 'tool-1',
      updatedAt: 1_500,
    },
    {
      id: 'art-docx',
      taskId: 't1',
      kind: 'office',
      version: 1,
      title: '季度方案',
      source: { type: 'workspace-file', entryFile: docxPath, rootDir: taskDir },
      capabilities: {},
      createdAt: 1_600,
      createdByMessageId: 'a1',
      updatedAt: 1_600,
    },
    {
      id: 'art-svg',
      taskId: 't1',
      kind: 'image',
      mimeType: 'image/svg+xml',
      version: 1,
      title: 'diagram.svg',
      source: { type: 'workspace-file', entryFile: svgPath, rootDir: taskDir },
      capabilities: {},
      createdAt: 1_700,
      createdByMessageId: 'a1',
      updatedAt: 1_700,
    },
    {
      id: 'art-png',
      taskId: 't1',
      kind: 'image',
      mimeType: 'image/png',
      version: 1,
      title: 'chart.png',
      source: { type: 'workspace-file', entryFile: pngPath, rootDir: taskDir },
      capabilities: {},
      createdAt: 1_800,
      createdByMessageId: 'a1',
      updatedAt: 1_800,
    },
    {
      id: 'art-escape',
      taskId: 't1',
      kind: 'code',
      version: 1,
      title: 'escape.txt',
      source: { type: 'workspace-file', entryFile: symlinkPath, rootDir: taskDir },
      capabilities: {},
      createdAt: 1_900,
      createdByMessageId: 'a1',
      updatedAt: 1_900,
    },
    {
      id: 'art-huge',
      taskId: 't1',
      kind: 'pdf',
      version: 1,
      title: 'huge.bin',
      source: { type: 'workspace-file', entryFile: hugePath, rootDir: taskDir },
      capabilities: {},
      createdAt: 2_000,
      createdByMessageId: 'a1',
      updatedAt: 2_000,
    },
  ];

  const byId = new Map(descriptors.map((d) => [d.id, d]));
  const reader: RemoteArtifactReader = {
    get: (id) => byId.get(id) ?? null,
    getSnapshot: (taskId) => ({
      taskId,
      artifacts: descriptors.filter((d) => d.taskId === taskId),
      revision: 1,
      state: 'ready',
    }),
    entryPathOf: (id) => {
      const d = byId.get(id);
      return d && d.source.type === 'workspace-file' ? d.source.entryFile : null;
    },
    listMessageRefs: () => [],
  };

  const db = {
    getTask: (id: string) => (id === 't1' || id === 'dots' ? { id, cwd: taskDir } : undefined),
  };

  // 保存版本快照根（生产为 ~/.mybuddy）；测试用临时目录，避免写真实应用数据
  const service = new RemoteFileService(db as never, () => reader, undefined, root);
  const savedDir = join(root, 'durable', createHash('sha256').update('t1').digest('hex'), 'artifacts');
  mkdirSync(savedDir, { recursive: true });
  const savedBytes = Buffer.from('PK\x03\x04saved-delivery');
  const savedPath = join(savedDir, `${createHash('sha256').update(savedBytes).digest('hex')}.docx`);
  writeFileSync(savedPath, savedBytes);
  const savedId = `saved:${savedPath}`;
  const hugeSavedPath = join(savedDir, `${createHash('sha256').update('huge-saved').digest('hex')}.bin`);
  writeFileSync(hugeSavedPath, '');
  truncateSync(hugeSavedPath, REMOTE_FILE_MAX_BYTES + 1);

  // 1) enrichHistory: 非光栅图（PDF / DOCX / SVG）进入 fileArtifacts，光栅图 PNG 与逃逸符号链接不进入
  const baseHistory: RemoteTaskHistory = {
    taskId: 't1',
    messages: [
      { id: 'a1', role: 'assistant', text: '已生成文档', createdAt: 1_000, tools: [{ id: 'tool-1', tool: 'write', summary: '', status: 'completed' }] },
    ],
  };
  const enriched = await service.enrichHistory('t1', baseHistory);
  const fileIds = (enriched.fileArtifacts ?? []).map((f) => f.id);
  assert.ok(fileIds.includes('art-pdf'), 'PDF 应出现在 fileArtifacts');
  assert.ok(fileIds.includes('art-docx'), 'DOCX 应出现在 fileArtifacts');
  assert.ok(fileIds.includes('art-svg'), 'SVG 非光栅图应出现在 fileArtifacts');
  assert.ok(!fileIds.includes('art-png'), '光栅图 PNG 仍归 imageArtifacts，不得重复出现在 fileArtifacts');
  assert.ok(!fileIds.includes('art-escape'), '越权符号链接不得暴露在 fileArtifacts');
  const docxMeta = enriched.fileArtifacts!.find((f) => f.id === 'art-docx')!;
  assert.equal(docxMeta.name, '季度方案.docx', '标题缺少扩展名时应自动补齐源文件扩展名');
  assert.equal(docxMeta.mimeType, inferRemoteFileMimeType('季度方案.docx'));

  // 2) Dots 交付卡片：从原任务 t1 补齐文件版本、类型与大小
  const dotsHistory: RemoteTaskHistory = {
    taskId: 'dots',
    messages: [
      {
        id: 'd1',
        role: 'assistant',
        text: '交付完成',
        createdAt: 3_000,
        dotsDelivery: {
          taskId: 't1',
          title: '周报',
          kind: 'conclusion',
          files: [
            { id: 'art-pdf', name: '测试报告.pdf' },
            // Dots 保存版本产物：不在 Artifact 域注册，id 是 saved:<快照路径>
            { id: savedId, name: '交付文档.docx' },
          ],
        },
      },
    ],
  };
  const enrichedDots = await service.enrichHistory('dots', dotsHistory);
  const delivered = enrichedDots.messages[0]!.dotsDelivery!.files[0]!;
  assert.equal(delivered.version, 2);
  assert.equal(delivered.kind, 'pdf');
  assert.equal(delivered.sizeBytes, Buffer.from('%PDF-1.4\nhello world\n').length);
  const deliveredSaved = enrichedDots.messages[0]!.dotsDelivery!.files[1]!;
  assert.equal(deliveredSaved.name, '交付文档.docx', '保存版本沿用交付原始文件名');
  assert.equal(deliveredSaved.version, 0, '保存版本没有 artifact 版本号');
  assert.equal(deliveredSaved.sizeBytes, savedBytes.length);
  assert.equal(deliveredSaved.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

  // 3) openDownload: 正常下载、无版本下载、版本冲突 409、跨任务 404、符号链接 404、超 50 MB 413
  const okDownload = await service.openDownload('t1', 'art-pdf', 2);
  assert.equal(okDownload.fileName, '测试报告.pdf');
  assert.equal(okDownload.mimeType, 'application/pdf');
  assert.ok(typeof okDownload.createStream === 'function');
  const okNoVersion = await service.openDownload('t1', 'art-pdf');
  assert.equal(okNoVersion.version, 2);

  await assert.rejects(
    () => service.openDownload('t1', 'art-pdf', 1),
    (err: unknown) => err instanceof RemoteFileError && err.status === 409,
  );
  await assert.rejects(
    () => service.openDownload('dots', 'art-pdf'),
    (err: unknown) => err instanceof RemoteFileError && err.status === 404,
  );
  await assert.rejects(
    () => service.openDownload('t1', 'art-escape'),
    (err: unknown) => err instanceof RemoteFileError && err.status === 404,
  );
  await assert.rejects(
    () => service.openDownload('t1', 'art-huge'),
    (err: unknown) => err instanceof RemoteFileError && err.status === 413,
  );

  // 3b) Dots 保存版本：可下载、任务隔离、路径逃逸拒绝、超限拒绝
  const savedDownload = await service.openDownload('t1', savedId);
  assert.equal(savedDownload.version, 0);
  assert.equal(savedDownload.sizeBytes, savedBytes.length);
  const chunks: Buffer[] = [];
  for await (const chunk of savedDownload.createStream!()) chunks.push(Buffer.from(chunk as Buffer));
  assert.deepEqual(Buffer.concat(chunks), savedBytes);
  await assert.rejects(
    () => service.openDownload('dots', savedId),
    (err: unknown) => err instanceof RemoteFileError && err.status === 404,
    '保存版本必须绑定原任务，不能被其它任务借用',
  );
  await assert.rejects(
    () => service.openDownload('t1', `saved:${secretPath}`),
    (err: unknown) => err instanceof RemoteFileError && err.status === 404,
    '不在 durable 快照目录内的路径不得下载',
  );
  await assert.rejects(
    () => service.openDownload('t1', `saved:${hugeSavedPath}`),
    (err: unknown) => err instanceof RemoteFileError && err.status === 413,
  );

  // 4) Content-Disposition 中文文件名编码
  const cd = buildContentDisposition('测试报告.pdf');
  assert.ok(cd.includes("filename*=UTF-8''%E6%B5%8B%E8%AF%95%E6%8A%A5%E5%91%8A.pdf"));

  console.log('remote file artifacts tests passed');
} finally {
  rmSync(root, { recursive: true, force: true });
}
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
