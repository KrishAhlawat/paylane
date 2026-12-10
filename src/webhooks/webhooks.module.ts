import { Module } from "@nestjs/common";
import { FaultsModule } from "../faults/faults.module";
import { WebhookWorkerService } from "./webhook-worker.service";

@Module({
  imports: [FaultsModule],
  providers: [WebhookWorkerService],
  exports: [WebhookWorkerService],
})
export class WebhooksModule {}