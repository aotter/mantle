/**
 * Host schedule entrypoint: for portable static schedules, declare `source: { kind: schedule, cron }` Triggers in
 * manifests and call `runSchedule(env.DB, fromCloudflareCron(controller.cron))` from `../generated/schedules.js`
 * (or `runScheduleByName` from a hosted WFP / K8s runner). For dynamic `scheduledTime` jobs, branch here directly
 * (`toCloudflareCron` / `fromCloudflareCron` from "@aotter/mantle/cron" convert POSIX weekdays).
 */
export async function scheduled(controller: ScheduledController, _env: Env): Promise<void> {
  throw new Error(`No application schedule runs on '${controller.cron}'`);
}
