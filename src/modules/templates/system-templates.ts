import type { TransferBundle } from '../transfer/bundle';
export interface SystemTemplate {
  key: string;
  title: string;
  description: string;
  bundle: TransferBundle;
}
const file = (path: string, content: string) => ({
  path,
  contentKind: 'text' as const,
  mediaType: 'text/plain; charset=utf-8',
  bytes: Buffer.from(content),
});
export const systemTemplates: readonly SystemTemplate[] = [
  {
    key: 'blank',
    title: 'Порожній документ',
    description: 'Мінімальний документ Typst.',
    bundle: {
      entrypoint: 'main.typ',
      contextText: '',
      materials: [],
      files: [file('main.typ', '= Назва документа\n\nПочніть писати тут.\n')],
    },
  },
  {
    key: 'article',
    title: 'Стаття',
    description: 'Стаття з окремим файлом вступу та нумерацією сторінок.',
    bundle: {
      entrypoint: 'main.typ',
      contextText: '',
      materials: [],
      files: [
        file(
          'main.typ',
          '#set page(numbering: "1")\n#set heading(numbering: "1.")\n= Назва статті\n\nАвтор\n\n#include "sections/introduction.typ"\n\n== Висновки\nПідсумок роботи.\n',
        ),
        file('sections/introduction.typ', '== Вступ\nМета та передумови дослідження.\n'),
      ],
    },
  },
  {
    key: 'report',
    title: 'Звіт',
    description: 'Звіт із титульною сторінкою, змістом та розділом результатів.',
    bundle: {
      entrypoint: 'main.typ',
      contextText: '',
      materials: [],
      files: [
        file(
          'main.typ',
          '#set page(numbering: "1")\n#set heading(numbering: "1.")\n#align(center)[#text(size: 24pt)[Звіт]\n\nНазва роботи]\n#pagebreak()\n#outline(title: [Зміст])\n#pagebreak()\n= Мета\nОпишіть мету роботи.\n\n= Результати\nОпишіть результати.\n\n= Висновки\nПідсумок.\n',
        ),
      ],
    },
  },
  {
    key: 'bug-report',
    title: 'Баг-репорт',
    description: 'Опис помилки з кроками для відтворення, очікуваним і фактичним результатами.',
    bundle: {
      entrypoint: 'main.typ',
      contextText: '',
      materials: [],
      files: [
        file(
          'main.typ',
          `#set page(paper: "a4", margin: 22mm)
#set text(lang: "uk", size: 11pt, fill: rgb("#1e293b"))
#let accent = rgb("#185c79")
#show heading.where(level: 2): set text(fill: accent, size: 14pt)

#text(fill: accent, weight: "bold")[БАГ-РЕПОРТ]
= Назва помилки
Коротко опишіть, де й після якої дії виникає проблема.

#table(
  columns: (auto, 1fr),
  stroke: none,
  inset: 7pt,
  fill: (x, y) => if x == 0 { rgb("#e3eff4") } else { rgb("#f4f7fa") },
  [*Дата й автор*], [Дата виявлення та ім’я автора],
  [*Середовище*], [Версія застосунку, пристрій, ОС і браузер],
  [*Частота*], [Скільки разів помилка виникла з усіх спроб],
  [*Вплив*], [Кому й що заважає зробити помилка],
)

== Передумови
Укажіть потрібні права доступу, налаштування та тестові дані.

== Кроки для відтворення
+ Відкрийте потрібну сторінку або розділ.
+ Введіть дані або виберіть параметри.
+ Виконайте дію, після якої виникає помилка.

== Очікуваний результат
Що має відбутися після останнього кроку?

== Фактичний результат
Що сталося натомість? Наведіть точний текст повідомлення, якщо воно з’явилося.

== Додаткові матеріали
Додайте знімок екрана або посилання на запис. Приховайте персональні дані й секрети.
`,
        ),
      ],
    },
  },
];
