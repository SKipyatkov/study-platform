import { readFile } from 'node:fs/promises';
import { PDFDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';

const FONT_DIRECTORY = new URL('./assets/fonts/', import.meta.url);
let fontBytes;
let characterSet;
async function fonts() {
  fontBytes ??= Promise.all(['DejaVuSans.ttf', 'DejaVuSans-Bold.ttf'].map(name => readFile(new URL(name, FONT_DIRECTORY))));
  return fontBytes;
}
export async function validateCertificateNames(input) {
  const values = [text(input.studentName, 'имя ученика', 160), text(input.courseTitle, 'название курса', 160)];
  const [regularBytes] = await fonts();
  characterSet ??= new Set(fontkit.create(regularBytes).characterSet);
  if (values.some(value => [...value].some(character => !characterSet.has(character.codePointAt(0))))) {
    throw new Error('Имя или название содержит символы, отсутствующие в шрифте сертификата');
  }
}
const color = hex => rgb(...hex.match(/[a-f0-9]{2}/gi).map(n => parseInt(n, 16) / 255));
const colors = { ink: color('20213b'), purple: color('7650d5'), muted: color('626479'), lime: color('d0f388'), pale: color('f1ecfc'), border: color('dddbea') };

function text(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`Некорректное поле сертификата: ${name}`);
  }
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ');
}
function date(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error('Некорректная дата сертификата');
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Omsk' }).format(new Date(value));
}

function wrap(font, value, size, width) {
  const lines = []; let line = '';
  for (const word of value.split(' ')) {
    const next = line ? line + ' ' + word : word;
    if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
    if (line) { lines.push(line); line = ''; }
    // Long unbroken words must also fit the same box, without clipping.
    for (const character of word) {
      if (line && font.widthOfTextAtSize(line + character, size) > width) { lines.push(line); line = ''; }
      line += character;
    }
  }
  if (line) lines.push(line);
  return lines;
}
function layout(font, value, { width, height, maxSize, minSize }) {
  for (let size = maxSize; size >= minSize; size -= 0.5) {
    const lines = wrap(font, value, size, width), lineHeight = size * 1.28;
    if (lines.length * lineHeight <= height) return { size, lines, lineHeight };
  }
  throw new Error('Текст не помещается в шаблон сертификата');
}

/** A single school template. Caller must authorize access and supply issued snapshots. */
export async function renderCertificatePdf(input) {
  const studentName = text(input.studentName, 'имя ученика', 160);
  const courseTitle = text(input.courseTitle, 'название курса', 160);
  const number = text(input.number, 'номер', 64);
  const issued = date(input.issuedAt);
  const completed = date(input.completedAt || input.issuedAt);
  if (!Number.isInteger(input.grade) || input.grade < 2 || input.grade > 5) throw new Error('Итоговая оценка должна быть от 2 до 5');
  const schoolName = text(input.schoolName || 'Мастер кода', 'школа', 80);
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const [regularBytes, boldBytes] = await fonts();
  const regular = await pdf.embedFont(regularBytes, { subset: true });
  const bold = await pdf.embedFont(boldBytes, { subset: true });
  for (const value of [studentName, courseTitle, schoolName, number]) {
    const supported = new Set(regular.getCharacterSet());
    if ([...value].some(character => !supported.has(character.codePointAt(0)))) {
      throw new Error('Имя или название содержит символы, отсутствующие в шрифте сертификата');
    }
  }
  const page = pdf.addPage([841.89, 595.28]);
  const { width, height } = page.getSize();
  pdf.setTitle(`Сертификат ${number}`);
  pdf.setAuthor(schoolName);
  pdf.setSubject(`Завершение курса: ${courseTitle}`);
  pdf.setCreator('Мастер кода - образовательная платформа');
  pdf.setCreationDate(new Date(input.issuedAt));
  pdf.setModificationDate(new Date(input.issuedAt));
  const draw = (value, x, y, size, font = regular, ink = colors.ink) => page.drawText(value, { x, y, size, font, color: ink });
  const centered = (value, y, size, font = regular, ink = colors.ink) => draw(value, (width - font.widthOfTextAtSize(value, size)) / 2, y, size, font, ink);
  const block = (value, top, box, font = bold, ink = colors.ink) => {
    const result = layout(font, value, box);
    result.lines.forEach((line, index) => centered(line, top - index * result.lineHeight, result.size, font, ink));
    return top - (result.lines.length - 1) * result.lineHeight;
  };

  page.drawRectangle({ x: 0, y: 0, width, height, color: rgb(1, 1, 1) });
  page.drawRectangle({ x: 0, y: 0, width: 18, height, color: colors.purple });
  page.drawRectangle({ x: 39, y: 32, width: width - 78, height: height - 64, borderColor: colors.border, borderWidth: 0.8 });
  page.drawRectangle({ x: width - 101, y: height - 32, width: 62, height: 8, color: colors.lime });
  page.drawRectangle({ x: 68, y: 508, width: 40, height: 40, color: colors.purple });
  draw('</>', 74, 520, 16, bold, rgb(1, 1, 1));
  let schoolSize = 19;
  while (schoolSize > 8 && bold.widthOfTextAtSize(schoolName, schoolSize) > 420) schoolSize -= 0.5;
  draw(schoolName, 122, 526, schoolSize, bold);
  draw('УЧИМСЯ СОЗДАВАТЬ БУДУЩЕЕ', 122, 510, 8, regular, colors.muted);
  draw(`№ ${number}`, width - 72 - regular.widthOfTextAtSize(`№ ${number}`, 10), 528, 10, regular, colors.muted);
  if (input.demo) {
    draw('ТЕСТОВЫЙ СЕРТИФИКАТ', width - 72 - regular.widthOfTextAtSize('ТЕСТОВЫЙ СЕРТИФИКАТ', 9), 509, 9, bold, colors.purple);
  }
  centered('О ЗАВЕРШЕНИИ КУРСА', 459, 10, regular, colors.muted);
  centered('СЕРТИФИКАТ', 406, 43, bold, colors.purple);
  centered('Подтверждает, что', 372, 12, regular, colors.muted);
  block(studentName, 343, { width: 660, height: 64, maxSize: 28, minSize: 12 });
  centered('завершил(а) обучение по курсу', 278, 12, regular, colors.muted);
  block(courseTitle, 244, { width: 660, height: 80, maxSize: 22, minSize: 12 }, bold, colors.ink);

  page.drawLine({ start: { x: 75, y: 149 }, end: { x: width - 75, y: 149 }, color: colors.border, thickness: 0.8 });
  const columns = [{ x: 75, label: 'ДАТА ЗАВЕРШЕНИЯ', value: completed }, { x: 329, label: 'ИТОГОВАЯ ОЦЕНКА', value: String(input.grade) }, { x: 556, label: 'ДАТА ВЫДАЧИ', value: issued }];
  for (const column of columns) { draw(column.label, column.x, 125, 8, regular, colors.muted); draw(column.value, column.x, 104, 11, bold); }
  draw('Выдан онлайн-школой «Мастер кода»', 75, 66, 9, regular, colors.muted);
  draw('Номер и данные сохранены в реестре школы', 75, 51, 8, regular, colors.muted);
  draw('Практика. Любопытство. Новые идеи.', 519, 59, 9, regular, colors.purple);
  return pdf.save();
}
