import { mountOAuth } from '../modules/access/mount-oauth';
import { ValidationPipe } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { json, urlencoded, raw } from 'express';
import type { Express } from 'express';
import helmet from 'helmet';
import { HttpExceptionFilter } from '../common/errors/http-exception.filter';
import { requestContext } from '../common/http/request-context';
import { AppConfigService } from '../config/app-config.service';
import { configureApiRoutes } from './configure-api-routes';
import { setupSwagger } from './swagger';

export function configureApplication(app: INestApplication): void {
  const config = app.get(AppConfigService);
  (app.getHttpAdapter().getInstance() as Express).set('trust proxy', config.trustProxy);

  app.use(requestContext);
  app.use(helmet());
  if (config.mcpOAuthCookieKey) mountOAuth(app);
  app.enableCsrfProtection({ trustedOrigins: config.corsOrigins });
  // Bounded multi-file JSON; other routes retain the 1 MiB request limit.
  app.use('/api/projects/:projectId/changes', json({ limit: '8mb' }));
  app.use('/api/projects/:projectId/proposals', json({ limit: '8mb' }));
  app.use('/api/editor-sessions', json({ limit: '8mb' }));
  app.use('/mcp', json({ limit: '8mb' }));
  app.use('/api/integrations/github/webhook', raw({ type: 'application/json', limit: '512kb' }));
  app.use(json({ limit: '1mb' }));
  app.use(urlencoded({ extended: false, limit: '1mb' }));
  app.enableCors({
    origin: config.corsOrigins,
    exposedHeaders: [
      'X-Request-Id',
      'Content-Disposition',
      'WWW-Authenticate',
      'Mcp-Protocol-Version',
    ],
  });
  configureApiRoutes(app);
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
      validationError: { target: false, value: false },
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());

  if (config.swaggerEnabled) setupSwagger(app);
}
