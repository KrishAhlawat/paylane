import { Module } from "@nestjs/common";
import { FaultInjector, faultInjectorFromEnv } from "./fault-injector";

@Module({
  providers: [
    { provide: FaultInjector, useFactory: () => faultInjectorFromEnv() },
  ],
  exports: [FaultInjector],
})
export class FaultsModule {}