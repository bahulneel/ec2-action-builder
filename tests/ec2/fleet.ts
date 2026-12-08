import { expect } from "chai";
import {
  buildFleetLaunchTemplateOverrides,
  buildInstantCreateFleetInput,
  fleetUsesSpotCapacity,
  shouldUseCreateFleet,
} from "../../src/ec2/fleet";

describe("CreateFleet helpers", () => {
  it("detects multi-value inputs", () => {
    expect(shouldUseCreateFleet(["c5.large"], ["subnet-a"])).to.equal(false);
    expect(shouldUseCreateFleet(["c5.large", "m5.large"], ["subnet-a"])).to.equal(
      true
    );
    expect(shouldUseCreateFleet(["c5.large"], ["subnet-a", "subnet-b"])).to.equal(
      true
    );
  });

  it("builds overrides for every type x subnet pair", () => {
    expect(
      buildFleetLaunchTemplateOverrides(
        ["c5.large", "m5.large"],
        ["subnet-a", "subnet-b"]
      )
    ).to.deep.equal([
      { InstanceType: "c5.large", SubnetId: "subnet-a" },
      { InstanceType: "m5.large", SubnetId: "subnet-a" },
      { InstanceType: "c5.large", SubnetId: "subnet-b" },
      { InstanceType: "m5.large", SubnetId: "subnet-b" },
    ]);
  });

  it("builds instant fleet input with spot options", () => {
    const input = buildInstantCreateFleetInput({
      launchTemplateId: "lt-123",
      launchTemplateVersion: "1",
      instanceTypes: ["c5.large"],
      subnetIds: ["subnet-a", "subnet-b"],
      useSpot: true,
    });

    expect(input.Type).to.equal("instant");
    expect(input.TargetCapacitySpecification).to.deep.equal({
      TotalTargetCapacity: 1,
      DefaultTargetCapacityType: "spot",
    });
    expect(input.SpotOptions).to.deep.equal({
      AllocationStrategy: "price-capacity-optimized",
    });
    expect(input.LaunchTemplateConfigs?.[0].Overrides).to.deep.equal([
      { InstanceType: "c5.large", SubnetId: "subnet-a" },
      { InstanceType: "c5.large", SubnetId: "subnet-b" },
    ]);
  });

  it("uses on-demand fleet capacity when strategy is none", () => {
    expect(fleetUsesSpotCapacity("none")).to.equal(false);
    const input = buildInstantCreateFleetInput({
      launchTemplateId: "lt-123",
      launchTemplateVersion: "1",
      instanceTypes: ["c5.large", "m5.large"],
      subnetIds: ["subnet-a"],
      useSpot: false,
    });
    expect(input.TargetCapacitySpecification?.DefaultTargetCapacityType).to.equal(
      "on-demand"
    );
    expect(input.SpotOptions).to.be.undefined;
  });
});