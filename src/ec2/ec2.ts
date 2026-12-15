/**
 * Modifications copyright 2025 bahulneel/ec2-action-builder contributors.
 * SPDX-License-Identifier: Apache-2.0
 *
 * Derived from unblocked/ec2-action-builder (Apache-2.0).
 */

import { ConfigInterface } from "../config/config";
import * as _ from "lodash";
import { AwsCredentialIdentity } from "@smithy/types";
import {
  EC2,
  waitUntilInstanceRunning,
  DescribeSpotPriceHistoryCommandInput,
  _InstanceType,
  RunInstancesCommandInput,
  DescribeImagesCommand,
  RequestLaunchTemplateData,
  CreateLaunchTemplateCommandInput,
} from "@aws-sdk/client-ec2";
import {
  buildInstantCreateFleetInput,
  fleetUsesSpotCapacity,
  shouldUseCreateFleet,
} from "./fleet";
import { STS } from "@aws-sdk/client-sts";
import * as core from "@actions/core";
import { UserData } from "./userdata";
import { Ec2Pricing } from "./pricing";
import { VolumeType } from "@aws-sdk/client-ec2/dist-types/models/models_1";

interface Tag {
  Key: string;
  Value: string;
}

interface InstanceTypeInterface {
  name: string;
  vcpu: number;
}

interface FilterInterface {
  Name: string;
  Values: string[];
}

export class Ec2Instance {
  config: ConfigInterface;
  client: EC2;
  tags: Tag[];
  credentials: AwsCredentialIdentity;
  assumedRole: boolean = false;

  constructor(config: ConfigInterface) {
    this.config = config;
    this.credentials = {
      accessKeyId: this.config.awsAccessKeyId,
      secretAccessKey: this.config.awsSecretAccessKey,
      sessionToken: this.config.awsSessionToken,
    };

    this.client = new EC2({
      credentials: this.credentials,
      region: this.config.awsRegion,
    });

    this.tags = this.getTags();
  }

  async getEc2Client() {
    if (!this.assumedRole && this.config.awsAssumeRole) {
      this.assumedRole = !this.assumedRole;
      const credentials = await this.getCrossAccountCredentials();
      this.client = new EC2({
        credentials: credentials,
        region: this.config.awsRegion,
      });
    }
    return this.client;
  }

  getTags() {
    // Parse custom tags
    let customTags = [];
    if (this.config.ec2InstanceTags) {
      customTags = JSON.parse(this.config.ec2InstanceTags);
    }

    return [
      {
        Key: "Name",
        Value: `${this.config.githubRepo}-${this.config.githubJobId}`,
      },
      {
        Key: "github_ref",
        Value: this.config.githubRef,
      },
      {
        Key: "owner",
        Value: "EC2_ACTION_BUILDER",
      },
      {
        Key: "github_job_id",
        Value: this.config.githubJobId,
      },
      {
        Key: "github_repo",
        Value: this.config.githubRepo,
      },
      ...customTags,
    ];
  }

  async getCrossAccountCredentials(): Promise<AwsCredentialIdentity> {
    // if we have a valid session token then we just pass the credentials through
    // possibly this is due to an OIDC/OAuth flow
    if (
      typeof this.credentials.sessionToken == "string" &&
      this.credentials.sessionToken != ""
    ) {
      return Object.assign(this.credentials);
    }

    const stsClient = new STS({
      credentials: this.credentials,
      region: this.config.awsRegion,
    });

    const timestamp = new Date().getTime();
    const params = {
      RoleArn: this.config.awsIamRoleArn,
      RoleSessionName: `ec2-action-builder-${this.config.githubJobId}-${timestamp}`,
    };
    try {
      const data = await stsClient.assumeRole(params);
      if (
        data.Credentials &&
        data.Credentials.AccessKeyId &&
        data.Credentials.SecretAccessKey
      )
        return {
          accessKeyId: data.Credentials.AccessKeyId,
          secretAccessKey: data.Credentials.SecretAccessKey,
          sessionToken: data.Credentials.SessionToken,
        };

      core.error(`STS returned empty response`);
      throw Error("STS returned empty response");
    } catch (error) {
      core.error(`STS assume role failed`);
      throw error;
    }
  }

  async runInstances(params: RunInstancesCommandInput) {
    const client = await this.getEc2Client();

    try {
      return (await client.runInstances(params)).Instances;
    } catch (error) {
      core.error(`Failed to create instance(s)`);
      throw error;
    }
  }

  async getSubnetAz() {
    const client = await this.getEc2Client();
    try {
      const subnets = (
        await client.describeSubnets({
          SubnetIds: [this.config.ec2SubnetId],
        })
      ).Subnets;
      return subnets?.at(0)?.AvailabilityZone;
    } catch (error) {
      core.error(`Failed to lookup subnet az`);
      throw error;
    }
  }

  async getSpotInstancePrice(instanceType: string) {
    const client = await this.getEc2Client();
    const params: DescribeSpotPriceHistoryCommandInput = {
      AvailabilityZone: await this.getSubnetAz(),
      //EndTime: new Date || 'Wed Dec 31 1969 16:00:00 GMT-0800 (PST)' || 123456789,
      InstanceTypes: [
        (instanceType
          ? instanceType
          : this.config.ec2InstanceType) as _InstanceType,
      ],
      ProductDescriptions: [
        "Linux/UNIX",
        // 'Red Hat Enterprise Linux'
        // 'SUSE Linux'
        // 'Windows'
      ],
      StartTime: new Date(),
    };

    try {
      const spotPriceHistory = (await client.describeSpotPriceHistory(params))
        .SpotPriceHistory;

      return Number(spotPriceHistory?.at(0)?.SpotPrice);
    } catch (error) {
      core.error(`Failed to lookup spot instance price`);
      throw error;
    }
  }

  async getInstanceSizesForType(
    instanceClass: string,
    includeBareMetal: boolean = false
  ) {
    const client = await this.getEc2Client();
    var params = {
      Filters: [
        {
          Name: "instance-type",
          Values: [`${instanceClass}.*`],
        },
        {
          Name: "bare-metal",
          Values: [`${includeBareMetal}`],
        },
      ],
      MaxResults: 99,
    };

    var instanceTypesList: InstanceTypeInterface[] = [];
    var nextToken: string = "";
    do {
      const response = await client.describeInstanceTypes(params);
      response.InstanceTypes?.forEach(function (item) {
        if (item.InstanceType && item.VCpuInfo?.DefaultCores)
          instanceTypesList.push({
            name: item.InstanceType,
            vcpu: item.VCpuInfo?.DefaultCores,
          });
      });

      nextToken = response.NextToken ? response.NextToken : "";
      params = { ...params, ...{ NextToken: nextToken } };
    } while (nextToken);

    return _.orderBy(instanceTypesList, "vcpu");
  }

  async getNextLargerInstanceType(instanceType: string) {
    const instanceClass = instanceType.toLowerCase().split(".")[0];
    var instanceTypeList = await this.getInstanceSizesForType(instanceClass);
    instanceTypeList = instanceTypeList.filter(function (item) {
      return !item.name.includes("metal");
    });

    const currentInstanceTypeIndex = instanceTypeList
      .map(function (e) {
        return e.name;
      })
      .indexOf(instanceType);
    const nextInstanceTypeIndex =
      currentInstanceTypeIndex + 1 < instanceTypeList.length
        ? currentInstanceTypeIndex + 1
        : currentInstanceTypeIndex;
    return instanceTypeList[nextInstanceTypeIndex].name;
  }

  async bestSpotSizeForOnDemandPrice(instanceType: string) {
    const ec2Pricing = new Ec2Pricing(this.config);
    const currentOnDemandPrice = await ec2Pricing.getPriceForInstanceTypeUSD(
      instanceType ? instanceType : this.config.ec2InstanceType
    );
    var previousInstanceType = this.config.ec2InstanceType;
    var bestInstanceType = this.config.ec2InstanceType;
    do {
      const nextLargerInstance = await this.getNextLargerInstanceType(
        bestInstanceType
      );
      const spotPriceForLargerInstance = await this.getSpotInstancePrice(
        nextLargerInstance
      );

      previousInstanceType = bestInstanceType;
      if (
        spotPriceForLargerInstance > 0 &&
        currentOnDemandPrice > spotPriceForLargerInstance
      ) {
        bestInstanceType = nextLargerInstance;
      }
    } while (bestInstanceType != previousInstanceType);

    return bestInstanceType;
  }

  async getInstanceConfiguration(ec2SpotInstanceStrategy: string) {
    const ec2Pricing = new Ec2Pricing(this.config);
    const currentInstanceTypePrice =
      await ec2Pricing.getPriceForInstanceTypeUSD(this.config.ec2InstanceType);

    const userData = new UserData(this.config);

    var params: RunInstancesCommandInput = {
      ImageId: this.config.ec2AmiId,
      IamInstanceProfile: this.config.ec2IamInstanceProfile
        ? { Name: this.config.ec2IamInstanceProfile } // Assuming ec2IamInstanceProfile is a name, not an ARN
        : undefined,
      InstanceInitiatedShutdownBehavior: "terminate",
      InstanceMarketOptions: {},
      InstanceType: this.config.ec2InstanceType as _InstanceType,
      MaxCount: 1,
      MinCount: 1,
      SecurityGroupIds: [this.config.ec2SecurityGroupId],
      SubnetId: this.config.ec2SubnetId,
      TagSpecifications: [
        {
          ResourceType: "instance",
          Tags: this.tags,
        },
        {
          ResourceType: "volume",
          Tags: this.tags,
        },
      ],
      UserData: await userData.getUserData(),
      BlockDeviceMappings: undefined,
    };

    // Add EBS volume if one was requested
    const sizeGB =
      parseInt(this.config.ec2InstanceRootDiskSizeGB.trim(), 10) || 0;
    if (sizeGB > 0) {
      const deviceInfo = await this.getRootDeviceInfo(this.config.ec2AmiId);

      if (!deviceInfo || !deviceInfo?.isEbs) {
        throw Error(`${this.config.ec2AmiId} must support EBS as volume type`);
      }

      params.BlockDeviceMappings = [
        {
          DeviceName: deviceInfo.deviceName,
          Ebs: {
            VolumeSize: Number(this.config.ec2InstanceRootDiskSizeGB),
            VolumeType: this.config.ec2InstanceRootDiskEbsClass as VolumeType,
            DeleteOnTermination: true, // Ensure volume is deleted on termination
          },
        },
      ];
    }

    switch (ec2SpotInstanceStrategy.toLowerCase()) {
      case "spotonly": {
        params.InstanceMarketOptions = {
          MarketType: "spot",
          SpotOptions: {
            InstanceInterruptionBehavior: "terminate",
            MaxPrice: `${await this.getSpotInstancePrice(
              this.config.ec2InstanceType
            )}`,
            SpotInstanceType: "one-time",
          },
        };
        break;
      }
      case "besteffort": {
        const spotInstanceTypePrice = await this.getSpotInstancePrice(
          this.config.ec2InstanceType
        );
        if (
          currentInstanceTypePrice &&
          spotInstanceTypePrice < currentInstanceTypePrice
        )
          params.InstanceMarketOptions = {
            MarketType: "spot",
            SpotOptions: {
              InstanceInterruptionBehavior: "terminate",
              MaxPrice: `${currentInstanceTypePrice}`,
              SpotInstanceType: "one-time",
            },
          };
        break;
      }
      case "maxperformance": {
        params.InstanceType = (await this.bestSpotSizeForOnDemandPrice(
          this.config.ec2InstanceType
        )) as _InstanceType;
        params.InstanceMarketOptions = {
          MarketType: "spot",
          SpotOptions: {
            InstanceInterruptionBehavior: "terminate",
            MaxPrice: currentInstanceTypePrice.toString(),
            SpotInstanceType: "one-time",
          },
        };
        break;
      }
      case "none": {
        params.InstanceMarketOptions = {};
        break;
      }
      default: {
        throw new TypeError("Invalid value for ec2_spot_instance_strategy");
      }
    }

    return params;
  }

  async getInstanceStatus(instanceId: string) {
    const client = await this.getEc2Client();
    try {
      const instanceList = (
        await client.describeInstanceStatus({ InstanceIds: [instanceId] })
      ).InstanceStatuses;
      return instanceList?.at(0);
    } catch (error) {
      core.error(`Failed to lookup status for instance ${instanceId}`);
      throw error;
    }
  }

  async getInstancesForTags() {
    const client = await this.getEc2Client();
    const filters: FilterInterface[] = [];
    for (const tag of this.tags) {
      filters.push({
        Name: `tag:${tag.Key}`,
        Values: [tag.Value],
      });
    }
    try {
      var params = {
        Filters: filters,
        MaxResults: 99,
      };

      const reservation = (
        await client.describeInstances(params)
      ).Reservations?.at(0);
      return reservation?.Instances?.at(0);
    } catch (error) {
      core.error(`Failed to lookup status for instance for tags ${filters}`);
      throw error;
    }
  }

  async waitForInstanceRunningStatus(instanceId: string) {
    const client = await this.getEc2Client();
    try {
      await waitUntilInstanceRunning(
        {
          client,
          maxWaitTime: 200,
        },
        { InstanceIds: [instanceId] }
      );
      core.info(`AWS EC2 instance ${instanceId} is up and running`);
      return;
    } catch (error) {
      core.error(`AWS EC2 instance ${instanceId} init error`);
      throw error;
    }
  }

  async terminateInstances(instanceId: string) {
    const client = await this.getEc2Client();
    try {
      await client.terminateInstances({ InstanceIds: [instanceId] });
      core.info(`AWS EC2 instance ${instanceId} is terminated`);
      return;
    } catch (error) {
      core.error(`Failed terminate instance ${instanceId}`);
      throw error;
    }
  }

  usesCreateFleet(): boolean {
    return shouldUseCreateFleet(
      this.config.ec2InstanceTypes,
      this.config.ec2SubnetIds
    );
  }

  launchTemplateName(): string {
    return `ec2-action-builder-${this.config.githubJobId}-${Date.now()}`;
  }

  async buildLaunchTemplateData(): Promise<RequestLaunchTemplateData> {
    const userData = new UserData(this.config);

    const launchTemplateData: RequestLaunchTemplateData = {
      ImageId: this.config.ec2AmiId,
      IamInstanceProfile: this.config.ec2IamInstanceProfile
        ? { Name: this.config.ec2IamInstanceProfile }
        : undefined,
      InstanceInitiatedShutdownBehavior: "terminate",
      SecurityGroupIds: [this.config.ec2SecurityGroupId],
      TagSpecifications: [
        {
          ResourceType: "instance",
          Tags: this.tags,
        },
        {
          ResourceType: "volume",
          Tags: this.tags,
        },
      ],
      UserData: await userData.getUserData(),
    };

    const sizeGB =
      parseInt(this.config.ec2InstanceRootDiskSizeGB.trim(), 10) || 0;
    if (sizeGB > 0) {
      const deviceInfo = await this.getRootDeviceInfo(this.config.ec2AmiId);

      if (!deviceInfo || !deviceInfo?.isEbs) {
        throw Error(`${this.config.ec2AmiId} must support EBS as volume type`);
      }

      launchTemplateData.BlockDeviceMappings = [
        {
          DeviceName: deviceInfo.deviceName,
          Ebs: {
            VolumeSize: Number(this.config.ec2InstanceRootDiskSizeGB),
            VolumeType: this.config.ec2InstanceRootDiskEbsClass as VolumeType,
            DeleteOnTermination: true,
          },
        },
      ];
    }

    return launchTemplateData;
  }

  async createEphemeralLaunchTemplate(): Promise<{
    launchTemplateId: string;
    launchTemplateName: string;
    launchTemplateVersion: string;
  }> {
    const client = await this.getEc2Client();
    const launchTemplateName = this.launchTemplateName();
    const params: CreateLaunchTemplateCommandInput = {
      LaunchTemplateName: launchTemplateName,
      LaunchTemplateData: await this.buildLaunchTemplateData(),
      TagSpecifications: [
        {
          ResourceType: "launch-template",
          Tags: this.tags,
        },
      ],
    };

    try {
      const response = await client.createLaunchTemplate(params);
      const launchTemplateId = response.LaunchTemplate?.LaunchTemplateId;
      const version =
        response.LaunchTemplate?.LatestVersionNumber?.toString() ?? "$Latest";
      if (!launchTemplateId) {
        throw new Error("CreateLaunchTemplate did not return a template id");
      }
      return {
        launchTemplateId,
        launchTemplateName,
        launchTemplateVersion: version,
      };
    } catch (error) {
      core.error("Failed to create launch template for CreateFleet");
      throw error;
    }
  }

  async deleteLaunchTemplateByName(launchTemplateName: string): Promise<void> {
    const client = await this.getEc2Client();
    try {
      await client.deleteLaunchTemplate({
        LaunchTemplateName: launchTemplateName,
      });
      core.info(`Deleted launch template ${launchTemplateName}`);
    } catch (error) {
      core.warning(
        `Failed to delete launch template ${launchTemplateName}: ${error}`
      );
    }
  }

  findLaunchedFleetInstance(fleetResult: {
    Instances?: {
      InstanceIds?: string[];
      InstanceType?: string;
      LaunchTemplateAndOverrides?: {
        Overrides?: { InstanceType?: string; SubnetId?: string };
      };
    }[];
  }) {
    return fleetResult.Instances?.find(
      (entry) => entry.InstanceIds && entry.InstanceIds.length > 0
    );
  }

  formatCreateFleetErrors(
    errors: { ErrorCode?: string; ErrorMessage?: string; LaunchTemplateAndOverrides?: unknown }[]
  ): string {
    return errors
      .map((entry) => {
        const code = entry.ErrorCode ?? "UnknownError";
        const message = entry.ErrorMessage ?? "No error message";
        return `${code}: ${message}`;
      })
      .join("; ");
  }

  async launchWithCreateFleet(): Promise<{
    instanceId: string;
    instanceType: string;
    subnetId: string;
  }> {
    const useSpot = fleetUsesSpotCapacity(this.config.ec2SpotInstanceStrategy);
    core.info(
      `Launching EC2 instance via CreateFleet (instant, ${
        useSpot ? "spot" : "on-demand"
      }) across ${this.config.ec2InstanceTypes.length} instance type(s) and ${
        this.config.ec2SubnetIds.length
      } subnet(s)`
    );

    let launchTemplateName: string | undefined;
    try {
      const launchTemplate = await this.createEphemeralLaunchTemplate();
      launchTemplateName = launchTemplate.launchTemplateName;

      const client = await this.getEc2Client();
      const fleetInput = buildInstantCreateFleetInput({
        launchTemplateId: launchTemplate.launchTemplateId,
        launchTemplateVersion: launchTemplate.launchTemplateVersion,
        instanceTypes: this.config.ec2InstanceTypes,
        subnetIds: this.config.ec2SubnetIds,
        useSpot,
      });

      const fleetResult = await client.createFleet(fleetInput);

      const fleetInstance = this.findLaunchedFleetInstance(fleetResult);
      const instanceId = fleetInstance?.InstanceIds?.[0];

      if (fleetResult.Errors && fleetResult.Errors.length > 0) {
        for (const entry of fleetResult.Errors) {
          const code = entry.ErrorCode ?? "UnknownError";
          const message = entry.ErrorMessage ?? "No error message";
          core.warning(`CreateFleet error: ${code}: ${message}`);
        }
        if (!instanceId) {
          const message = this.formatCreateFleetErrors(fleetResult.Errors);
          core.error(
            `CreateFleet could not fulfill capacity (${message})`
          );
          throw new Error(
            `CreateFleet could not fulfill capacity (${message})`
          );
        }
      }

      if (!instanceId) {
        const errorDetail =
          fleetResult.Errors && fleetResult.Errors.length > 0
            ? this.formatCreateFleetErrors(fleetResult.Errors)
            : "no errors reported";
        core.error("CreateFleet succeeded but returned no instance id");
        throw new Error(
          `CreateFleet returned no running instance (${errorDetail})`
        );
      }

      const override =
        fleetInstance?.LaunchTemplateAndOverrides?.Overrides;
      const instanceType =
        fleetInstance?.InstanceType ??
        override?.InstanceType ??
        this.config.ec2InstanceType;
      const subnetId =
        override?.SubnetId ?? this.config.ec2SubnetId;

      core.info(
        `CreateFleet launched instance ${instanceId} (${instanceType} in subnet ${subnetId})`
      );

      return { instanceId, instanceType, subnetId };
    } finally {
      if (launchTemplateName) {
        await this.deleteLaunchTemplateByName(launchTemplateName);
      }
    }
  }

  async getRootDeviceInfo(
    amiId: string
  ): Promise<{ deviceName: string; isEbs: boolean } | undefined> {
    const client = await this.getEc2Client();

    try {
      const command = new DescribeImagesCommand({ ImageIds: [amiId.trim()] });
      const response = await client.send(command);

      if (response.Images && response.Images.length > 0) {
        const image = response.Images[0];
        if (image.RootDeviceName && image.RootDeviceType) {
          return {
            deviceName: image.RootDeviceName,
            isEbs: image.RootDeviceType.includes("ebs"),
          };
        }
        return { deviceName: "", isEbs: false };
      }
    } catch (error) {
      core.error("Error querying AMI information:", error);
      throw error;
    }
  }
}
