import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as logs from 'aws-cdk-lib/aws-logs';

const BACKEND_PORT = 8080;
const FRONTEND_PORT = 80;
const DB_PORT = 5432;
const DB_NAME = 'appdb';

export class ThreeTierStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ---------------------------------------------------------------- network
    // Three subnet layers per AZ: public (ALB, NAT), private (Fargate), isolated (RDS).
    // Isolated subnets have no route to the internet at all.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 1, // single NAT keeps cost and provisioning time down
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'app', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
        { name: 'data', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    // --------------------------------------------------------- security groups
    // Each tier gets its own group; access is granted by referencing the upstream
    // group rather than CIDR ranges, so only that specific tier can connect.
    const albSg = new ec2.SecurityGroup(this, 'AlbSg', {
      vpc,
      description: 'Public ALB: HTTP from the internet',
    });
    albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP from anywhere');

    const frontendSg = new ec2.SecurityGroup(this, 'FrontendSg', {
      vpc,
      description: 'Frontend tasks: only from ALB',
    });
    frontendSg.addIngressRule(albSg, ec2.Port.tcp(FRONTEND_PORT), 'ALB to frontend');

    const backendSg = new ec2.SecurityGroup(this, 'BackendSg', {
      vpc,
      description: 'Backend tasks: only from ALB',
    });
    backendSg.addIngressRule(albSg, ec2.Port.tcp(BACKEND_PORT), 'ALB to backend');

    const dbSg = new ec2.SecurityGroup(this, 'DbSg', {
      vpc,
      description: 'RDS: only from backend tasks',
      allowAllOutbound: false, // a database has no reason to initiate connections
    });
    dbSg.addIngressRule(backendSg, ec2.Port.tcp(DB_PORT), 'Backend to PostgreSQL');

    // ---------------------------------------------------------------- database
    // fromGeneratedSecret creates the master credentials in Secrets Manager;
    // no password ever appears in code or the CloudFormation template.
    const db = new rds.DatabaseInstance(this, 'Database', {
      engine: rds.DatabaseInstanceEngine.postgres({
        version: rds.PostgresEngineVersion.VER_16,
      }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [dbSg],
      credentials: rds.Credentials.fromGeneratedSecret('appadmin'),
      databaseName: DB_NAME,
      allocatedStorage: 20,
      multiAz: false,
      publiclyAccessible: false,
      storageEncrypted: true,
      // Demo settings so `cdk destroy` leaves nothing behind.
      deletionProtection: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const dbSecret = db.secret!;

    // --------------------------------------------------------------------- ECS
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });

    const backendTask = new ecs.FargateTaskDefinition(this, 'BackendTask', {
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    backendTask.addContainer('backend', {
      image: ecs.ContainerImage.fromAsset(path.join(__dirname, '../../backend')),
      portMappings: [{ containerPort: BACKEND_PORT }],
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'backend',
        logRetention: logs.RetentionDays.ONE_WEEK,
      }),
      environment: {
        PORT: String(BACKEND_PORT),
        DB_NAME,
      },
      // Resolved by ECS at task start using the execution role. The values never
      // touch the task definition, so they are not visible in the console or API.
      secrets: {
        DB_HOST: ecs.Secret.fromSecretsManager(dbSecret, 'host'),
        DB_PORT: ecs.Secret.fromSecretsManager(dbSecret, 'port'),
        DB_USER: ecs.Secret.fromSecretsManager(dbSecret, 'username'),
        DB_PASSWORD: ecs.Secret.fromSecretsManager(dbSecret, 'password'),
      },
    });

    const frontendTask = new ecs.FargateTaskDefinition(this, 'FrontendTask', {
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    frontendTask.addContainer('frontend', {
      image: ecs.ContainerImage.fromAsset(path.join(__dirname, '../../frontend')),
      portMappings: [{ containerPort: FRONTEND_PORT }],
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'frontend',
        logRetention: logs.RetentionDays.ONE_WEEK,
      }),
    });

    const backendService = new ecs.FargateService(this, 'BackendService', {
      cluster,
      taskDefinition: backendTask,
      desiredCount: 1,
      minHealthyPercent: 100,
      circuitBreaker: { rollback: true }, // fail fast and roll back a bad deploy
      securityGroups: [backendSg],
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    });

    const frontendService = new ecs.FargateService(this, 'FrontendService', {
      cluster,
      taskDefinition: frontendTask,
      desiredCount: 1,
      minHealthyPercent: 100,
      circuitBreaker: { rollback: true }, // fail fast and roll back a bad deploy
      securityGroups: [frontendSg],
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    });

    // ------------------------------------------------------------ load balancer
    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc,
      internetFacing: true,
      securityGroup: albSg,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
    });

    const frontendTg = new elbv2.ApplicationTargetGroup(this, 'FrontendTg', {
      vpc,
      port: FRONTEND_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      targets: [frontendService],
      healthCheck: { path: '/', healthyHttpCodes: '200' },
      deregistrationDelay: cdk.Duration.seconds(10),
    });

    const backendTg = new elbv2.ApplicationTargetGroup(this, 'BackendTg', {
      vpc,
      port: BACKEND_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      targets: [backendService],
      // /health ignores the DB on purpose, so a DB outage doesn't churn tasks.
      healthCheck: { path: '/health', healthyHttpCodes: '200' },
      deregistrationDelay: cdk.Duration.seconds(10),
    });

    const listener = alb.addListener('Http', {
      port: 80,
      open: false, // ingress is already defined on albSg above
      defaultAction: elbv2.ListenerAction.forward([frontendTg]), // /* -> frontend
    });

    listener.addAction('ApiRoute', {
      priority: 10,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/api/*'])],
      action: elbv2.ListenerAction.forward([backendTg]),
    });

    // ----------------------------------------------------------------- outputs
    new cdk.CfnOutput(this, 'AppUrl', { value: `http://${alb.loadBalancerDnsName}` });
  }
}
