import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, PDFDict } from 'pdf-lib';
import { renderCertificatePdf, validateCertificateNames } from '../server/certificate-pdf.mjs';

const issued = {
  studentName: 'Саша Морозов', courseTitle: 'Python: от идеи к программе',
  number: 'MK-2026-000001', completedAt: '2026-11-26T12:00:00Z', issuedAt: '2026-11-27T12:00:00Z', grade: 5, demo: true,
};
test('certificate PDF embeds Cyrillic fonts and stays on one A4 landscape page for normal and maximum-length names', async () => {
  for (const data of [issued, { ...issued, studentName: 'Ж'.repeat(160), courseTitle: 'Ш'.repeat(160) }]) {
    const bytes = await renderCertificatePdf(data);
    assert.equal(Buffer.from(bytes).subarray(0, 5).toString(), '%PDF-');
    const document = await PDFDocument.load(bytes);
    assert.equal(document.getPageCount(), 1);
    const page = document.getPage(0);
    assert.ok(page.getWidth() > page.getHeight());
    assert.equal(document.getTitle(), `Сертификат ${issued.number}`);
    assert.equal(document.getSubject(), `Завершение курса: ${data.courseTitle}`);
    const fonts = page.node.Resources().lookup(PDFName.of('Font'), PDFDict);
    assert.equal(new Set(fonts.keys().map(key => String(fonts.get(key)))).size, 2);
  }
});
test('certificate renderer rejects invalid values or unsupported glyphs before issuing an unreadable file', async () => {
  await assert.rejects(renderCertificatePdf({ ...issued, studentName: '' }), /имя ученика/);
  await assert.rejects(renderCertificatePdf({ ...issued, courseTitle: 'x'.repeat(161) }), /название курса/);
  await assert.rejects(renderCertificatePdf({ ...issued, grade: 6 }), /оценка/);
  await assert.rejects(renderCertificatePdf({ ...issued, issuedAt: 'not a date' }), /дата/);
  await assert.rejects(validateCertificateNames({ ...issued, studentName: 'Ученик 🦄' }), /шрифте/);
});
