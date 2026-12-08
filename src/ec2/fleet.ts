/**
 * Modifications copyright 2025 bahulneel/ec2-action-builder contributors.
 * SPDX-License-Identifier: Apache-2.0
 *
 * Derived from unblocked/ec2-action-builder (Apache-2.0).
 */

import {
  _InstanceType,
  CreateFleetCommandInput,
  DefaultTargetCapacityType,
  FleetLaunchTemplateOverridesRequest,
} from "@aws-sdk/client-ec2";

export function buildFleetLaunchTemplateOverrides(
  instanceTypes: string[],
  subnetIds: string[]
): FleetLaunchTemplateOverridesRequest[] {
  const overrides: FleetLaunchTemplateOverridesRequest[] = [];
  for (const subnetId of subnetIds) {
    for (const instanceType of instanceTypes) {
      overrides.push({
        InstanceType: instanceType as _InstanceType,
        SubnetId: subnetId,
      });
    }
  }
  return overrides;
}

export function buildInstantCreateFleetInput(params: {
  launchTemplateId: string;
  launchTemplateVersion: string;
  instanceTypes: string[];
  subnetIds: string[];
  useSpot: boolean;
}): CreateFleetCommandInput {
  const targetCapacityType: DefaultTargetCapacityType = params.useSpot
    ? "spot"
    : "on-demand";

  const input: CreateFleetCommandInput = {
    Type: "instant",
    LaunchTemplateConfigs: [
      {
        LaunchTemplateSpecification: {
          LaunchTemplateId: params.launchTemplateId,
          Version: params.launchTemplateVersion,
        },
        Overrides: buildFleetLaunchTemplateOverrides(
          params.instanceTypes,
          params.subnetIds
        ),
      },
    ],
    TargetCapacitySpecification: {
      TotalTargetCapacity: 1,
      DefaultTargetCapacityType: targetCapacityType,
    },
  };

  if (params.useSpot) {
    input.SpotOptions = {
      AllocationStrategy: "price-capacity-optimized",
    };
  }

  return input;
}

export function shouldUseCreateFleet(
  instanceTypes: string[],
  subnetIds: string[]
): boolean {
  return instanceTypes.length > 1 || subnetIds.length > 1;
}

export function fleetUsesSpotCapacity(ec2SpotInstanceStrategy: string): boolean {
  return ec2SpotInstanceStrategy.toLowerCase() !== "none";
}