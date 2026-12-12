import { Global, Module } from '@nestjs/common';
import { MailService } from './mail.service';
import { ProviderAlertService } from './provider-alert.service';

/**
 * Global because both root modules need it and neither should grow a mail
 * import chain to get it: the API sends password resets, and the slim
 * `WorkerAppModule` has to be able to warn the operator that the provider
 * stopped accepting our calls.
 *
 * It holds no entities and no HTTP surface, so it costs the worker nothing.
 */
@Global()
@Module({
  providers: [MailService, ProviderAlertService],
  exports: [MailService, ProviderAlertService],
})
export class MailModule {}
