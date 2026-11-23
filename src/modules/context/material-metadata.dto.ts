import { ApiProperty } from '@nestjs/swagger';
import { entityIdSchema } from '../../common/http/entity-id-schema';
export class MaterialMetadataDto {
  @ApiProperty(entityIdSchema) materialId!: number;
  @ApiProperty(entityIdSchema) versionId!: number;
  name!: string;
  sha256!: string;
  sizeBytes!: number;
  mediaType!: string;
}
