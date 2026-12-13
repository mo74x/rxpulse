import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { AppConfigService } from './config/app-config.service';
import { RedactingLoggerService } from './common/logger/redacting-logger.service';

async function bootstrap() {
  const role = process.env.APP_ROLE ?? 'all';

  if (role === 'worker') {
    const workerApp = await NestFactory.createApplicationContext(AppModule, {
      bufferLogs: true,
    });
    const logger = workerApp.get(RedactingLoggerService);
    workerApp.useLogger(logger);
    workerApp.enableShutdownHooks();
    logger.log('BullMQ worker process started (APP_ROLE=worker)', 'Bootstrap');
    return;
  }

  const app = await NestFactory.create(AppModule, {
    rawBody: true,
    bufferLogs: true,
  });

  const logger = app.get(RedactingLoggerService);
  app.useLogger(logger);

  app.use(helmet());
  app.enableShutdownHooks();

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Telehealth Order Pipeline')
    .setDescription('Event-driven telehealth order lifecycle & SLA monitor')
    .setVersion('1.0.0')
    .addApiKey({ type: 'apiKey', name: 'x-api-key', in: 'header' }, 'api-key')
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document);

  const config = app.get(AppConfigService);
  const port = config.get('PORT');
  await app.listen(port);
  logger.log(
    `API running on http://localhost:${port} (APP_ROLE=${role}, Swagger: http://localhost:${port}/docs)`,
    'Bootstrap',
  );
}

bootstrap();  