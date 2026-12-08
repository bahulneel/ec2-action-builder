/**
 * Modifications copyright 2025 bahulneel/ec2-action-builder contributors.
 * SPDX-License-Identifier: Apache-2.0
 *
 * Derived from unblocked/ec2-action-builder (Apache-2.0).
 */

import { ActionConfig } from "./config/config";
import { Ec2Instance } from "./ec2/ec2";
import * as core from "@actions/core";
import { GithubClient } from "./github/github";
import { assertIsError } from "./utils/utils";

function setOutput(
  label: string,
  ec2InstanceId: string,
  ec2InstanceType: string,
  ec2SubnetId: string
) {
  core.setOutput("label", label);
  core.setOutput("ec2-instance-id", ec2InstanceId);
  core.setOutput("ec2-instance-type", ec2InstanceType);
  core.setOutput("ec2-subnet-id", ec2SubnetId);
}

function spotStrategiesForConfig(ec2SpotInstanceStrategy: string): string[] {
  switch (ec2SpotInstanceStrategy) {
    case "maxperformance": {
      core.info(
        "Ec2 spot instance strategy is set to 'MaxPerformance' with 'SpotOnly' and 'None' as fallback"
      );
      return ["MaxPerformance", "SpotOnly"];
    }
    case "besteffort": {
      core.info(
        "Ec2 spot instance strategy is set to 'BestEffort' with 'None' as fallback"
      );
      return ["BestEffort", "none"];
    }
    default: {
      core.info(
        `Ec2 spot instance strategy is set to ${ec2SpotInstanceStrategy}`
      );
      return [ec2SpotInstanceStrategy];
    }
  }
}

async function launchSingleSubnetInstance(
  config: ActionConfig,
  ec2Client: Ec2Instance
): Promise<{ instanceId: string; instanceType: string; subnetId: string }> {
  const ec2SpotStrategies = spotStrategiesForConfig(
    config.ec2SpotInstanceStrategy
  );

  let instanceId = "";
  let instanceType = config.ec2InstanceType;
  const subnetId = config.ec2SubnetId;

  for (const ec2Strategy of ec2SpotStrategies) {
    core.info(`Starting instance with ${ec2Strategy} strategy`);
    const instanceConfig = await ec2Client.getInstanceConfiguration(ec2Strategy);
    try {
      const response = await ec2Client.runInstances(instanceConfig);
      if (response?.length && response.length > 0 && response[0].InstanceId) {
        instanceId = response[0].InstanceId;
        instanceType =
          response[0].InstanceType ?? config.ec2InstanceType;
        break;
      }
    } catch (error) {
      if (
        error?.name &&
        error.name === "InsufficientInstanceCapacity" &&
        ec2SpotStrategies.length > 0 &&
        ec2Strategy.toLocaleUpperCase() != "none"
      ) {
        core.warning(
          "Failed to create instance due to 'InsufficientInstanceCapacity', trying fallback strategy next"
        );
      } else {
        throw error;
      }
    }
  }

  if (!instanceId) {
    core.error("Failed to get ID of running instance");
    throw Error("Failed to get ID of running instance");
  }

  return { instanceId, instanceType, subnetId };
}

async function start() {
  const config = new ActionConfig();
  const ec2Client = new Ec2Instance(config);
  const ghClient = new GithubClient(config);

  const launchResult = ec2Client.usesCreateFleet()
    ? await ec2Client.launchWithCreateFleet()
    : await launchSingleSubnetInstance(config, ec2Client);

  await ec2Client.waitForInstanceRunningStatus(launchResult.instanceId);
  await ghClient.pollForRunnerCreation([config.githubActionRunnerLabel]);

  setOutput(
    config.githubActionRunnerLabel,
    launchResult.instanceId,
    launchResult.instanceType,
    launchResult.subnetId
  );
}

async function stop() {
  try {
    core.info("Starting instance cleanup");
    const config = new ActionConfig();
    const ec2Client = new Ec2Instance(config);
    const ghClient = new GithubClient(config);
    const instanceId = await ec2Client.getInstancesForTags();
    if (instanceId?.InstanceId)
      await ec2Client.terminateInstances(instanceId?.InstanceId);
    const result = await ghClient.removeRunnerWithLabels([
      config.githubActionRunnerLabel,
    ]);
    if (result) core.info("Finished instance cleanup");
    else throw Error("Failed to cleanup instance");
  } catch (error) {
    core.info(error);
  }
}

(async function () {
  try {
    await start();
  } catch (error) {
    await stop();
    assertIsError(error);
    core.error(error);
    core.setFailed(error.message);
  }
})();