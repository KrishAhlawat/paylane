import { Module } from "@nestjs/common";
import { WebhookWorkerService } from "./webhook-worker.service";

@Module({ providers: [WebhookWorkerService], exports: [WebhookWorkerService] })
export class WebhooksModule {}