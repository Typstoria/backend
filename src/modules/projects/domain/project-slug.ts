export const projectSlugPattern = /^(?![0-9]+$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const projectSlugMaxLength = 80;

const ukrainianLetters: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'h',
  ґ: 'g',
  д: 'd',
  е: 'e',
  є: 'ie',
  ж: 'zh',
  з: 'z',
  и: 'y',
  і: 'i',
  ї: 'i',
  й: 'i',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'kh',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ь: '',
  ю: 'iu',
  я: 'ia',
};

const initialLetters: Record<string, string> = {
  є: 'ye',
  ї: 'yi',
  й: 'y',
  ю: 'yu',
  я: 'ya',
};

export function projectSlugBase(title: string): string {
  const slug = title
    .normalize('NFC')
    .toLowerCase()
    .replace(/['’ʼ]/gu, '')
    .replace(/[а-щьюяєіїґ]+/gu, (word) =>
      Array.from(
        word,
        (letter, index) =>
          (index === 0 ? initialLetters[letter] : undefined) ?? ukrainianLetters[letter] ?? letter,
      ).join(''),
    )
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) return 'proiekt';
  return /^[0-9]+$/.test(slug) ? 'proiekt-' + slug : slug;
}
