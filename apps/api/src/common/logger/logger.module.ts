import { Global, Module } from '@nestjs/common';
import { RedactingLoggerService } from './redacting-logger.service';

@Global()
@Module({
  providers: [RedactingLoggerService],
  exports: [RedactingLoggerService],
})
export class LoggerModule {}