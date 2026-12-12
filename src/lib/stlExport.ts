import * as THREE from 'three';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import JSZip from 'jszip';
import type { TextContours } from './fonts';
import { DEFAULT_FILE_NAME, fileStem } from './fileName';
import { assemblyMarks, fasteners, jointType, magnetSpec, type LampSettings } from './lampTypes';
import { lithoRange, stripLayout } from './litho';
import type { LampDesign } from './wallGenerator';

export interface PrintPart {
  id: string;
  name: string;
  file: string;
  geometry: THREE.BufferGeometry;
  /** Bounding box in print orientation, mm. */
  size: [number, number, number];
  note: string;
  /** Flip 180° around X before exporting to place the flat top on the print bed. */
  flip?: boolean;
}

function sizeOf(geometry: THREE.BufferGeometry): [number, number, number] {
  geometry.computeBoundingBox();
  const box = geometry.boundingBox!;
  const size = box.getSize(new THREE.Vector3());
  return [size.x, size.y, size.z];
}

export function listParts(design: LampDesign): PrintPart[] {
  const s = design.settings;
  const round = s.shape === 'round';
  const parts: PrintPart[] = [
    {
      id: 'base',
      name: 'Корпус',
      file: '01-korpus.stl',
      geometry: design.base,
      size: [0, 0, 0],
      note: s.lithophane && s.lithoLight === 'strip'
        ? 'Дном на стол. Внутри по контуру — место для наклейки LED-ленты.'
        : 'Дном на стол. Дно крепится к стене.',
    },
    design.litho
      ? {
          id: 'litho',
          name: 'Крышка-литография',
          file: '02-kryshka-litografiya.stl',
          geometry: design.litho,
          size: [0, 0, 0],
          flip: s.lithoSide === 'inner',
          note: s.lithoSide === 'inner'
            ? 'Гладкой лицевой стороной на стол. Рельеф внутри, крышка заменяет обычную.'
            : s.lidFit === 'rim'
              ? 'Рельеф снаружи, с бортиком. В слайсере поставьте вертикально на ребро или включите поддержки.'
              : 'Плоской изнанкой на стол, рельеф снаружи (вверх). Заменяет обычную крышку.',
        }
      : {
          id: 'lid',
          name: 'Крышка',
          file: '02-kryshka.stl',
          geometry: design.lid,
          size: [0, 0, 0],
          note: s.lidFit === 'rim' ? 'Плоской стороной на стол, бортиком вверх.' : 'Плоской стороной на стол.',
        },
    {
      id: 'stand',
      name: s.ledCube && s.ledCubeMount === 'integral' ? 'Стойка с кубом для LED' : 'Стойка светодиода',
      file: '03-stoyka.stl',
      geometry: design.stand,
      size: [0, 0, 0],
      note: s.ledCube && s.ledCubeMount === 'integral'
        ? (s.standFit === 'glue' ? 'Переверните кубом на стол — так не нужны поддержки.' : 'С кубом на верхушке. Проверьте поддержки и способ установки в крышку.')
        : (s.standFit === 'press' ? 'Фланцем на стол.' : 'Вертикально.'),
      flip: s.ledCube && s.ledCubeMount === 'integral' && s.standFit === 'glue',
    },
  ];
  if (design.ledCube) parts.push({
    id: 'ledCube',
    name: 'Куб для светодиодов',
    file: '03b-kub-svetodiodov.stl',
    geometry: design.ledCube,
    size: [0, 0, 0],
    flip: true,
    note: `Плоским верхом на стол, гнездом вверх. Надевается на верхушку стойки (${s.ledCubeSize}×${s.ledCubeSize}×${s.ledCubeSize} мм).`,
  });
  design.panels.forEach((panel, index) => parts.push({
    id: `wall-${panel.side}`,
    name: round ? 'Цилиндрическая стенка' : `Стенка: ${panel.title.toLowerCase()}`,
    file: `0${index + 4}-${round ? 'cilindr' : `stenka-${panel.side}`}.stl`,
    geometry: panel.geometry,
    size: [0, 0, 0],
    note: round ? 'Вертикально, сплошным поясом на стол. Проверьте нависания в слайсере.' : 'Плашмя, наружной стороной на стол.',
  }));
  if (design.battery) parts.push({
    id: 'battery',
    name: 'Отсек для батареек',
    file: '08-otsek-batareek.stl',
    geometry: design.battery,
    size: [0, 0, 0],
    note: s.batteryMount === 'screw'
      ? 'Плашмя. Крепится двумя саморезами M2×4.'
      : s.batteryMount === 'clip'
        ? 'Плашмя. Защёлкивается между зажимами на дне корпуса.'
        : s.batteryMount === 'slot'
          ? 'Плашмя. Вдвигается по направляющим на дне.'
          : 'Плашмя. Вклеивается в дно корпуса.',
  });
  if (design.carrier) parts.push({
    id: 'carrier',
    name: 'Держатель светодиодов под крышку',
    file: '09-derzhatel-svetodiodov.stl',
    geometry: design.carrier,
    size: [0, 0, 0],
    note: `Плашмя. ${s.lithoLightCount} шт. светодиодов 5 мм вставляются в гнёзда.`,
  });
  for (const part of parts) part.size = sizeOf(part.geometry);
  return parts;
}

function binarySTL(part: PrintPart): Uint8Array {
  const geometry = part.geometry.clone();
  if (part.flip) geometry.rotateX(Math.PI);
  geometry.computeBoundingBox();
  const bounds = geometry.boundingBox;
  if (!bounds || bounds.isEmpty()) throw new Error('Деталь пуста.');
  geometry.translate(-(bounds.min.x + bounds.max.x) / 2, -(bounds.min.y + bounds.max.y) / 2, -bounds.min.z);
  const result = new STLExporter().parse(new THREE.Mesh(geometry), { binary: true }) as DataView<ArrayBuffer>;
  const bytes = new Uint8Array(result.buffer.slice(result.byteOffset, result.byteOffset + result.byteLength));
  geometry.dispose();
  return bytes;
}

export function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadDataUrl(dataUrl: string, filename: string) {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function exportPart(part: PrintPart, name = part.file) {
  download(new Blob([binarySTL(part) as BlobPart], { type: 'model/stl' }), `${fileStem(name, fileStem(part.file))}.stl`);
}

export function formatPairs(n: number): string {
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${n} пар`;
  if (mod10 === 1) return `${n} пара`;
  if (mod10 >= 2 && mod10 <= 4) return `${n} пары`;
  return `${n} пар`;
}

export function assemblySteps(s: LampSettings): string[] {
  const round = s.shape === 'round';
  const joint = jointType(s);
  const pairs = fasteners(s).length;
  const m = magnetSpec(s);
  const steps: string[] = [];
  if (s.keyholes) steps.push('Вкрутите в стену два самореза с головкой до 7 мм, оставив зазор 3 мм. Расстояние между ними возьмите по отверстиям в дне корпуса.');
  if (s.ledCube) {
    if (s.ledCubeMount === 'separate') {
      steps.push(s.standFit === 'press'
        ? 'Вставьте стойку в отверстие крышки изнутри: фланец упрётся в крышку снизу. Посадка плотная, клей не нужен.'
        : 'Вставьте стойку в отверстие крышки и закрепите клеем.');
      steps.push(`Пропустите провода через стойку и центральное отверстие куба (${s.ledCubeSize}×${s.ledCubeSize}×${s.ledCubeSize} мм), наденьте куб на верхушку стойки и наклейте на его грани отрезки светодиодной ленты.`);
    } else {
      steps.push(s.standFit === 'glue'
        ? 'Вставьте стойку с кубом в отверстие крышки сверху (куб остаётся снаружи) и закрепите клеем.'
        : 'Установите стойку с кубом на крышку (учтите, что цельный куб и фланец не проходят сквозь отверстие крышки — при необходимости выберите раздельную печать куба).');
      steps.push(`Пропустите провода через канал стойки и куба (${s.ledCubeSize}×${s.ledCubeSize}×${s.ledCubeSize} мм) и наклейте отрезки светодиодной ленты на его грани.`);
    }
  } else {
    steps.push('Пропустите провода основного светодиода через стойку. Закрепите светодиод на тонких проводах примерно в 15 мм над стойкой, светящей стороной к стене.');
    steps.push(s.standFit === 'press'
      ? 'Вставьте стойку в отверстие крышки изнутри: фланец упрётся в крышку снизу. Посадка плотная, клей не нужен.'
      : 'Вставьте стойку в отверстие крышки и закрепите клеем.');
  }
  if (s.cableNotch) steps.push('Выведите провод питания через вырез внизу корпуса.');
  if (s.lithophane) {
    if (s.lithoLight === 'strip') {
      const strip = stripLayout(s);
      steps.push(`Наклейте светодиодную ленту шириной ${strip.width} мм (длина ~${Math.ceil(strip.length / 10)} см) по внутреннему контуру стенок корпуса, диодами внутрь${strip.hasLedge ? ', опирая нижний край на внутренний направляющий буртик' : ''}.`);
    } else {
      steps.push(`Вставьте ${s.lithoLightCount} шт. светодиодов 5 мм в гнёзда держателя и положите держатель на дно корпуса: светодиоды смотрят вверх, на крышку.`);
    }
  }
  if (s.batteryType !== 'none') steps.push(s.batteryMount === 'screw'
    ? 'Отсек для батареек прикрутите к дну корпуса двумя саморезами M2×4 через ушки (в полу есть направляющие отверстия).'
    : s.batteryMount === 'clip'
      ? 'Вдавите отсек для батареек сверху между зажимами на дне корпуса до щелчка.'
      : s.batteryMount === 'slot'
        ? 'Вдвиньте отсек для батареек по рельсам на дне корпуса.'
        : 'Вклейте отсек для батареек в дно корпуса.');
  steps.push(s.batteryType === '18650'
    ? 'Установите держатель 18650 с защитой и выключателем; соблюдайте полярность.'
    : s.batteryType !== 'none'
      ? 'Установите контакты и выключатель в отсек для батареек, провода выведите через вырез.'
      : 'Подключите питание (USB 5 В или батарейки с выключателем).');
  if (s.assemblyMarks && assemblyMarks(s).length > 0) {
    steps.push(round
      ? 'Совместите вырезанную цифру «1» на цилиндре и на верхней части корпуса, чтобы рисунок стоял ровно.'
      : `Совместите стенки с корпусом по вырезанным цифрам (${s.assemblyMarkSide === 'inner' ? 'с внутренней стороны стенок' : 'с внешней стороны стенок'}): 1 — верхняя, 2 — правая, 3 — нижняя, 4 — левая.`);
  }
  if (joint === 'snap') steps.push(round
    ? 'Наденьте цилиндр на корпус сплошным поясом к стене и надавите до щелчка: гибкие язычки с крючками войдут в карманы корпуса.'
    : 'Вставьте каждую стенку сверху вниз в парные наружные скобы корпуса до щелчка: скобы прижмут стенку к корпусу, а гибкий язычок зафиксирует её в кармане.');
  else if (joint === 'dovetail') steps.push(round
    ? 'Совместите рейки цилиндра с пазами корпуса и надвиньте цилиндр сверху вниз до стены.'
    : 'Совместите рейку каждой стенки с пазом корпуса и надвиньте стенку сверху вниз до стены.');
  else if (joint === 'screw') steps.push(`Приложите стенки к корпусу и прикрутите саморезами M2×6 (${pairs} шт.) через отверстия в нижнем поясе. Не перетягивайте: пластик мягкий.`);
  else if (joint === 'magnet') steps.push(`Вклейте магниты ${m.label} (${formatPairs(pairs)} = ${pairs * 2} шт.) в глухие карманы корпуса и стенок разными полюсами друг к другу (проверьте притяжение до клея). Затем приложите стенки.`);
  else if (joint === 'bayonet') steps.push('Совместите вертикальные пазы цилиндра со штифтами корпуса, надвиньте до упора и поверните цилиндр по часовой стрелке (если смотреть спереди).');
  else steps.push('Приклейте стенки к корпусу.');
  steps.push(s.lithophane
    ? 'Поставьте крышку-литографию на корпус (вместо обычной): стойка проходит через отверстие, рисунок смотрит от стены. Крышку ставьте после стенок.'
    : s.lidFit === 'rim'
      ? 'Вдавите крышку в корпус: бортик войдёт внутрь стенок корпуса и удержится трением. Крышку ставьте после стенок.'
      : 'Приклейте крышку на корпус.');
  if (s.keyholes) steps.push('Наденьте светильник отверстиями на саморезы и опустите вниз.');
  return steps;
}

export async function exportLamp(design: LampDesign, fileName = DEFAULT_FILE_NAME) {
  const name = fileStem(fileName);
  const zip = new JSZip();
  const parts = listParts(design);
  for (const part of parts) zip.file(part.file, binarySTL(part));
  const s = design.settings;
  const joint = jointType(s);
  const pairs = fasteners(s).length;
  const m = magnetSpec(s);
  const range = lithoRange(s);
  const strip = stripLayout(s);
  const size = s.shape === 'round' ? `диаметр ${s.diameter} мм` : `${s.baseWidth} × ${s.baseLength} мм`;
  const notes: string[] = [
    'Перед печатью всего комплекта напечатайте корпус и одну стенку, чтобы проверить посадку. При тугой посадке увеличьте зазор, при слабой уменьшите.',
  ];
  if (joint === 'snap') notes.push(`Защёлки: глубина зацепа ${s.snapDepth} мм, свободный ход ${s.snapPlay} мм. Для снятия обесточьте светильник, подведите пластиковую лопатку в выемку под язычком, отведите его от корпуса и сдвиньте стенку перпендикулярно стене. Не тяните за тонкий рисунок.`);
  if (s.batteryType !== 'none') notes.push(`Отсек ${design.batteryInfo?.label ?? ''} спроектирован без пружинных контактов: их нужно подобрать отдельно.`);
  if (s.ledCube) notes.push(`Куб для светодиодов: ${s.ledCubeSize} × ${s.ledCubeSize} × ${s.ledCubeSize} мм (${s.ledCubeMount === 'separate' ? 'отдельная деталь на стойку' : 'целиком со стойкой'}), центр на высоте ${s.lightHeight} мм от стены. Крупный источник и несколько диодов делают тень мягче, чем одиночный SMD.`);
  if (s.lithophane) {
    const orientNote = s.lithoSide === 'inner'
      ? 'Рельеф расположен внутри; STL уже ориентирован гладкой лицевой стороной вниз.'
      : s.lidFit === 'rim'
        ? 'Рельеф расположен снаружи (с бортиком снизу); для чистой печати лучше развернуть крышку вертикально на ребро.'
        : 'Рельеф расположен снаружи; STL ориентирован плоской изнанкой вниз.';
    notes.push(`Литография: толщина пластины ${range.minT.toFixed(2)}–${range.maxT.toFixed(2)} мм. ${orientNote} Для проверки оттенков сначала напечатайте пробный участок тем же белым или полупрозрачным пластиком.`);
    notes.push(s.lithoLight === 'strip'
      ? `Подсветка литографии: светодиодная лента шириной ${strip.width} мм, длина ~${Math.ceil(strip.length / 10)} см (${strip.length.toFixed(0)} мм), клеится по внутреннему контуру стенок корпуса диодами внутрь.`
      : `Подсветка литографии: ${s.lithoLightCount} шт. светодиодов 5 мм на держателе внутри корпуса (отдельный контур от основного светодиода на стойке).`);
  }
  if (joint === 'screw') notes.push(`Крепление на саморезы: ${pairs} шт. M2 длиной 6 мм, не перетягивайте.`);
  if (joint === 'magnet') notes.push(`Магнитное крепление: ${formatPairs(pairs)} (${pairs * 2} шт.) дисковых магнитов ${m.label}. Карманы Ø${m.pocketD.toFixed(1)} × ${m.pocketDepth.toFixed(2)} мм. Вклеивайте разными полюсами (N к S), чтобы детали притягивались.`);
  notes.push('Используйте только безопасное низковольтное питание (USB 5 В или батарейки) и токоограничивающий резистор для светодиодов.');
  notes.push('Физическая печать и сборка этой конструкции не проверялись.');

  const lines = [
    'ГЕНЕРАТОР ТЕНЕВЫХ СВЕТИЛЬНИКОВ',
    `Проект: ${name}`,
    '',
    'Единицы STL: миллиметры.',
    `Форма: ${s.shape === 'round' ? 'круглая' : 'прямоугольная'}, ${size}. Высота корпуса ${s.baseHeight} мм.`,
    `Светодиод на высоте ${s.lightHeight} мм от стены. Стенки ${s.panelHeight} мм, толщина ${s.thickness} мм. Зазор посадки ${s.clearance} мм.`,
    `Усиление стенок: контуры +${s.webBoost} мм, нижний пояс +${s.panelBaseBand} мм, ${s.connect ? `перемычки ${s.bridgeWidth} мм` : 'без перемычек'}.`,
    '',
    'ДЕТАЛИ',
    ...parts.map(part => `${part.file} — ${part.name}, ${part.size.map(v => v.toFixed(1)).join(' × ')} мм. ${part.note}`),
    '',
    'СБОРКА',
    ...assemblySteps(s).map((step, index) => `${index + 1}. ${step}`),
    '',
    'ВАЖНО',
    ...notes,
  ];
  zip.file('README.txt', lines.join('\n'));
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  download(blob, `${name}.zip`);
}

/** Vector silhouette for laser cutting, vinyl or editing. */
export function silhouetteSVG(raw: TextContours, options: { fillRule: CanvasFillRule; invert?: boolean; outline?: boolean; lineWidth?: number }): string {
  const { minX, minY, maxX, maxY } = raw.bounds;
  const stroke = options.outline ? Math.max(0.5, options.lineWidth ?? 3) * 1.2 : 0;
  const pad = options.invert ? 0.08 * Math.max(maxX - minX, maxY - minY) : stroke / 2 + 1;
  const width = maxX - minX + pad * 2, height = maxY - minY + pad * 2;
  const path = raw.contours.map(contour => contour.map((p, i) => `${i ? 'L' : 'M'}${(p.x - minX + pad).toFixed(2)} ${(maxY - p.y + pad).toFixed(2)}`).join('') + 'Z').join('');
  const shape = options.outline
    ? `<path d="${path}" fill="none" stroke="${options.invert ? '#fff' : '#000'}" stroke-width="${stroke.toFixed(2)}" stroke-linejoin="round" stroke-linecap="round"/>`
    : `<path d="${path}" fill="${options.invert ? '#fff' : '#000'}" fill-rule="${options.fillRule}"/>`;
  const background = options.invert ? `<rect width="${width.toFixed(2)}" height="${height.toFixed(2)}" fill="#000"/>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width.toFixed(2)} ${height.toFixed(2)}" width="${width.toFixed(1)}mm" height="${height.toFixed(1)}mm">${background}${shape}</svg>`;
}
