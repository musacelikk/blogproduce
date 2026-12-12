import { WorkerAppModule } from './worker-app.module';
import { WorkerModule } from './worker.module';
import { MailModule } from '../mail/mail.module';
import { ProviderAlertService } from '../mail/provider-alert.service';
import { WorkerService } from './worker.service';

/**
 * The worker boots `WorkerAppModule`, not `AppModule`.
 *
 * `WorkerService` now injects `ProviderAlertService`, so the provider has to be
 * reachable from that root. If it is not, the worker does not degrade — it
 * fails to start, which on the deploy platform is a crash loop. That is the
 * same failure the autopilot API controller shipped with, and the reason this
 * file exists beside `autopilot-api.wiring.spec.ts`.
 *
 * Module metadata is read by reflection rather than by booting: a boot needs a
 * database, and an unreachable one makes TypeORM retry forever so the graph is
 * never resolved and the absence of an error reads as success.
 */
function importsOf(module: unknown): unknown[] {
  return Reflect.getMetadata('imports', module as object) ?? [];
}

describe('worker alerting wiring', () => {
  it('registers MailModule in the root the worker actually boots', () => {
    expect(importsOf(WorkerAppModule)).toContain(MailModule);
  });

  it('exports the provider the worker injects', () => {
    const exports = Reflect.getMetadata('exports', MailModule) ?? [];
    expect(exports).toContain(ProviderAlertService);
  });

  it('is global, so WorkerModule does not have to import it itself', () => {
    // @Global() is what makes the export reach WorkerService without
    // WorkerModule listing MailModule in its own imports.
    const isGlobal = Reflect.getMetadata('__module:global__', MailModule);
    const workerImports = importsOf(WorkerModule);
    expect(isGlobal === true || workerImports.includes(MailModule)).toBe(true);
  });

  it('still declares WorkerService, which is what the root boots for', () => {
    const providers = Reflect.getMetadata('providers', WorkerModule) ?? [];
    expect(providers).toContain(WorkerService);
  });
});
