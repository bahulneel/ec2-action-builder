import { expect } from "chai";
import { Ec2Instance } from "../../src/ec2/ec2";
import { ConfigInterface } from "../../src/config/config";

function minimalConfig(
  overrides: Partial<ConfigInterface> = {}
): ConfigInterface {
  return {
    awsAccessKeyId: "key",
    awsSecretAccessKey: "secret",
    awsSessionToken: "",
    awsRegion: "eu-west-2",
    awsIamRoleArn: "",
    awsAssumeRole: false,
    githubToken: "token",
    githubJobId: "job-123",
    githubRef: "refs/heads/main",
    githubRepo: "owner/repo",
    githubActionRunnerVersion: "2.300.0",
    githubActionRunnerExtraCliArgs: "",
    githubActionRunnerLabel: "ec2-runner-job-123",
    githubJobStartTtlSeconds: "0",
    githubApiRetryDelay: 10,
    ec2InstanceType: "m7i.large",
    ec2InstanceTypes: ["m7a.large", "m7i.large"],
    ec2AmiId: "ami-123",
    ec2IamInstanceProfile: "",
    ec2InstanceRootDiskSizeGB: "0",
    ec2InstanceRootDiskEbsClass: "gp2",
    ec2InstanceIamRole: "",
    ec2InstanceTags: "[]",
    ec2InstanceTtl: "60",
    ec2SecurityGroupId: "sg-123",
    ec2SubnetId: "subnet-a",
    ec2SubnetIds: ["subnet-a", "subnet-b", "subnet-c"],
    ec2SpotInstanceStrategy: "spotonly",
    ...overrides,
  };
}

describe("CreateFleet launch", () => {
  it("succeeds when CreateFleet reports errors but returns an instance", async () => {
    const ec2 = new Ec2Instance(minimalConfig());
    let createFleetCalls = 0;

    ec2.createEphemeralLaunchTemplate = async () => ({
      launchTemplateId: "lt-1",
      launchTemplateName: "lt-name",
      launchTemplateVersion: "1",
    });
    ec2.deleteLaunchTemplateByName = async () => undefined;
    ec2.getEc2Client = async () =>
      ({
        createFleet: async () => {
          createFleetCalls += 1;
          return {
            Errors: [
              {
                ErrorCode: "InvalidFleetConfiguration",
                ErrorMessage: "m7a.large not supported in eu-west-2d",
              },
            ],
            Instances: [
              {
                InstanceIds: ["i-success"],
                InstanceType: "m7i.large",
                LaunchTemplateAndOverrides: {
                  Overrides: { SubnetId: "subnet-b", InstanceType: "m7i.large" },
                },
              },
            ],
          };
        },
      }) as never;

    const result = await ec2.launchWithCreateFleet();
    expect(result.instanceId).to.equal("i-success");
    expect(result.instanceType).to.equal("m7i.large");
    expect(result.subnetId).to.equal("subnet-b");
    expect(createFleetCalls).to.equal(1);
  });

  it("fails when CreateFleet reports errors and no instance launched", async () => {
    const ec2 = new Ec2Instance(minimalConfig());

    ec2.createEphemeralLaunchTemplate = async () => ({
      launchTemplateId: "lt-1",
      launchTemplateName: "lt-name",
      launchTemplateVersion: "1",
    });
    ec2.deleteLaunchTemplateByName = async () => undefined;
    ec2.getEc2Client = async () =>
      ({
        createFleet: async () => ({
          Errors: [
            {
              ErrorCode: "InsufficientInstanceCapacity",
              ErrorMessage: "No capacity",
            },
          ],
          Instances: [],
        }),
      }) as never;

    let thrown: Error | undefined;
    try {
      await ec2.launchWithCreateFleet();
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown).to.be.instanceOf(Error);
    expect(thrown!.message).to.include("InsufficientInstanceCapacity");
    expect(thrown!.message).to.include("No capacity");
  });
});

describe("getInstancesForTags", () => {
  it("uses tag-prefixed EC2 filter names for describeInstances", async () => {
    const ec2 = new Ec2Instance(minimalConfig());
    let capturedFilters: { Name: string; Values: string[] }[] = [];

    ec2.getEc2Client = async () =>
      ({
        describeInstances: async (params: {
          Filters: { Name: string; Values: string[] }[];
        }) => {
          capturedFilters = params.Filters;
          return {
            Reservations: [{ Instances: [{ InstanceId: "i-cleanup" }] }],
          };
        },
      }) as never;

    const instance = await ec2.getInstancesForTags();
    expect(instance?.InstanceId).to.equal("i-cleanup");
    expect(capturedFilters.every((f) => f.Name.startsWith("tag:"))).to.equal(
      true
    );
    expect(capturedFilters.map((f) => f.Name)).to.include("tag:github_job_id");
    expect(capturedFilters.map((f) => f.Name)).to.not.include("github_job_id");
  });
});