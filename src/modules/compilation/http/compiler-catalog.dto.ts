export class CatalogPackageDto {
  namespace!: string;
  name!: string;
  version!: string;
  import!: string;
}
export class CatalogFontDto {
  name!: string;
  sha256!: string;
  sizeBytes!: number;
}
export class CompilerCatalogDto {
  configured!: boolean;
  sha256!: string;
  packages!: CatalogPackageDto[];
  fonts!: CatalogFontDto[];
}
