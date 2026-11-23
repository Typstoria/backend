import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsObject,
  IsString,
  Length,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { entityIdSchema } from '../../common/http/entity-id-schema';
import { ProjectFileDto, FileRevisionQueryDto } from '../projects/http/projects.dto';
export class CreateEditorSessionDto extends FileRevisionQueryDto {}
export class EditorFileDto extends ProjectFileDto {
  uri!: string;
  documentVersion!: number;
}
export class EditorSessionDto {
  id!: string;
  projectId!: number;
  revisionId!: number;
  mainFileId!: number;
  files!: EditorFileDto[];
  webSocketPath!: string;
  ticket!: string;
  ticketExpiresAt!: string;
  expiresAt!: string;
}
export class EditorPositionDto {
  @IsInt() @Min(0) @Max(1048576) line!: number;
  @IsInt() @Min(0) @Max(1048576) character!: number;
}
export class UpdateEditorFileDto {
  @IsInt() @Min(1) @Max(2147483647) expectedDocumentVersion!: number;
  @IsString() content!: string;
}
export const editorMethods = [
  'completion',
  'hover',
  'definition',
  'formatting',
  'outline',
  'diagnostics',
] as const;
export type EditorMethod = (typeof editorMethods)[number];
export class EditorQueryDto {
  @ApiProperty(entityIdSchema) @IsInt() @Min(1) @Max(2147483647) fileId!: number;
  @IsInt() @Min(1) @Max(2147483647) documentVersion!: number;
  @ApiProperty({ enum: editorMethods }) @IsIn(editorMethods) method!: EditorMethod;
  @ApiPropertyOptional({ type: EditorPositionDto })
  @ValidateIf((_o, v: unknown) => v !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => EditorPositionDto)
  position?: EditorPositionDto;
}
export class EditorResultDto {
  revisionId!: number;
  fileId!: number;
  documentVersion!: number;
  @ApiProperty({ nullable: true, type: 'object', additionalProperties: true }) result!: unknown;
}
export class EditorUpdatedDto {
  fileId!: number;
  documentVersion!: number;
}
export class EditorTicketDto {
  ticket!: string;
  expiresAt!: string;
}
export class EditorFileParamDto {
  @IsString() @Length(1, 200) sessionId!: string;
}
