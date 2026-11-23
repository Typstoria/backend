import { Controller, Get, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AppConfigService } from '../../../config/app-config.service';
import { NoStoreInterceptor } from '../../identity/http/no-store.interceptor';
import { catalogMetadata } from '../infrastructure/typst-catalog';
import { CompilerCatalogDto } from './compiler-catalog.dto';
@Controller('compiler/catalog')
@ApiTags('Compiler catalog')
@ApiBearerAuth('bearer')
@UseInterceptors(NoStoreInterceptor)
export class CompilerCatalogController {
  constructor(private readonly config: AppConfigService) {}
  /** List available sealed packages/fonts without exposing host paths or asset bytes. Embedded/project fonts remain available. */
  @Get()
  get(): Promise<CompilerCatalogDto> {
    return catalogMetadata(this.config.typstCatalogPath);
  }
}
