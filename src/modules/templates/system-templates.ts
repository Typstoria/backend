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
];
