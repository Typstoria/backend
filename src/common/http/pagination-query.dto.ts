import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { parseEntityId } from '../ids/numeric-id';
import { entityIdSchema } from './entity-id-schema';

export class PaginationQueryDto {
  /** Exclusive cursor returned by the previous page. */
  @ApiProperty({ ...entityIdSchema, required: false })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? (parseEntityId(value) ?? value) : value,
  )
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2147483647)
  cursor?: number;

  /** Number of items per page. */
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 100, default: 20, required: false })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? (parseEntityId(value) ?? value) : value,
  )
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}
