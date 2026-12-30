import 'reflect-metadata';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { UserRole } from '../entities/user.entity';
import { BillingController } from './billing.controller';

/**
 * Every route under `billing/admin/*` moves money or entitlements, and the
 * controller-level guard is only `JwtAuthGuard` + `RolesGuard` — which on its
 * own proves someone is *logged in*, nothing more. The `@Roles(ADMIN)` on each
 * handler is what makes it admin-only, and forgetting it on one route is
 * invisible: it still returns 200, to anyone with an account.
 *
 * `extend-subscription` is the sharpest case. Unguarded it is a button any
 * customer can press to give themselves a paid plan forever.
 */
function routesOf(controller: any) {
  const prefix = Reflect.getMetadata(PATH_METADATA, controller) ?? '';
  const proto = controller.prototype;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor' && typeof proto[name] === 'function')
    .map((name) => {
      const path = Reflect.getMetadata(PATH_METADATA, proto[name]);
      const verb = Reflect.getMetadata(METHOD_METADATA, proto[name]);
      if (path === undefined) return null;
      return {
        name,
        verb,
        full: `${prefix}/${path}`.replace(/\/+/g, '/').replace(/\/$/, ''),
        roles: Reflect.getMetadata(ROLES_KEY, proto[name]),
      };
    })
    .filter(Boolean) as Array<{ name: string; verb: number; full: string; roles?: UserRole[] }>;
}

describe('billing admin routes', () => {
  const routes = routesOf(BillingController);

  it('publishes the extend-subscription route the admin panel calls', () => {
    const route = routes.find((r) => r.name === 'extendSubscription');
    expect(route).toBeDefined();
    expect(route!.full).toBe('billing/admin/users/:userId/extend-subscription');
    expect(route!.verb).toBe(RequestMethod.POST);
  });

  it('restricts it to admins', () => {
    const route = routes.find((r) => r.name === 'extendSubscription');
    expect(route!.roles).toContain(UserRole.ADMIN);
  });

  it('restricts every other admin route too', () => {
    const adminRoutes = routes.filter((r) => r.full.startsWith('billing/admin/'));
    expect(adminRoutes.length).toBeGreaterThan(4);

    const unguarded = adminRoutes.filter((r) => !(r.roles ?? []).includes(UserRole.ADMIN));
    expect(unguarded.map((r) => r.full)).toEqual([]);
  });

  it('leaves the customer-facing routes alone', () => {
    // If these ever gained @Roles(ADMIN) nobody could buy anything.
    const entitlement = routes.find((r) => r.name === 'getEntitlement');
    expect(entitlement?.roles).toBeUndefined();
  });
});
