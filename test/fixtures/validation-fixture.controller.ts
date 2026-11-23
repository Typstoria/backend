import { Body, Controller, Get, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ValidationFixtureDto } from './validation-fixture.dto';

@Controller('test-fixture')
export class ValidationFixtureController {
  @Get('ip')
  ip(@Req() request: Request): { ip: string } {
    return { ip: request.ip ?? '' };
  }
  /** Create a validation fixture. */
  @Post()
  create(@Body() body: ValidationFixtureDto): ValidationFixtureDto {
    return body;
  }
}
