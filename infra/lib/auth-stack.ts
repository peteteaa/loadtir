import { CfnOutput, Duration, RemovalPolicy, SecretValue, Stack, type StackProps } from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as iam from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";
import { LtFunction } from "./lambda";

export interface AuthStackProps extends StackProps {
  webOrigin: string;
  googleClientId?: string;
  googleClientSecretName?: string;
  authDomainPrefix?: string;
}

const LOCAL_ORIGIN = "http://localhost:5173";

export class AuthStack extends Stack {
  readonly userPool: cognito.UserPool;
  readonly userPoolClient: cognito.UserPoolClient;
  readonly domainBaseUrl: string;
  readonly googleEnabled: boolean;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);
    const { webOrigin } = props;

    // Open sign-up, no admin approval (PLAN.md change 6).
    this.userPool = new cognito.UserPool(this, "UserPool", {
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      keepOriginal: { email: true },
      passwordPolicy: { minLength: 12, requireLowercase: true, requireDigits: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      mfa: cognito.Mfa.OFF,
      removalPolicy: RemovalPolicy.DESTROY,
      deletionProtection: false,
    });

    const preSignUp = new LtFunction(this, "PreSignUpFn", {
      entry: "auth/pre-signup.ts",
      description: "Links Google sign-ins to an existing email/password user",
      timeout: Duration.seconds(10),
    });
    this.userPool.addTrigger(cognito.UserPoolOperation.PRE_SIGN_UP, preSignUp);
    // Separate policy on the role (not grants on the pool) to avoid a pool <-> function cycle.
    preSignUp.role!.attachInlinePolicy(
      new iam.Policy(this, "PreSignUpPolicy", {
        statements: [
          new iam.PolicyStatement({
            actions: ["cognito-idp:ListUsers", "cognito-idp:AdminLinkProviderForUser"],
            resources: [this.userPool.userPoolArn],
          }),
        ],
      }),
    );

    this.googleEnabled = !!(props.googleClientId && props.googleClientSecretName);
    let google: cognito.UserPoolIdentityProviderGoogle | undefined;
    if (this.googleEnabled) {
      google = new cognito.UserPoolIdentityProviderGoogle(this, "Google", {
        userPool: this.userPool,
        clientId: props.googleClientId!,
        clientSecretValue: SecretValue.secretsManager(props.googleClientSecretName!),
        scopes: ["openid", "email", "profile"],
        attributeMapping: {
          email: cognito.ProviderAttribute.GOOGLE_EMAIL,
          emailVerified: cognito.ProviderAttribute.GOOGLE_EMAIL_VERIFIED,
        },
      });
    }

    const domain = this.userPool.addDomain("Domain", {
      cognitoDomain: { domainPrefix: props.authDomainPrefix || `lt-auth-${this.account}` },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });

    this.userPoolClient = this.userPool.addClient("WebClient", {
      generateSecret: false,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [`${webOrigin}/auth/callback`, `${LOCAL_ORIGIN}/auth/callback`],
        logoutUrls: [`${webOrigin}/`, `${LOCAL_ORIGIN}/`],
      },
      supportedIdentityProviders: [
        cognito.UserPoolClientIdentityProvider.COGNITO,
        ...(this.googleEnabled ? [cognito.UserPoolClientIdentityProvider.GOOGLE] : []),
      ],
      preventUserExistenceErrors: true,
      idTokenValidity: Duration.hours(1),
      accessTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
      enableTokenRevocation: true,
    });
    if (google) this.userPoolClient.node.addDependency(google);

    // Managed login shows an error page unless a branding exists.
    const branding = new cognito.CfnManagedLoginBranding(this, "Branding", {
      userPoolId: this.userPool.userPoolId,
      clientId: this.userPoolClient.userPoolClientId,
      useCognitoProvidedValues: true,
    });
    branding.node.addDependency(domain);

    this.domainBaseUrl = domain.baseUrl();

    new CfnOutput(this, "UserPoolId", { value: this.userPool.userPoolId });
    new CfnOutput(this, "UserPoolClientId", { value: this.userPoolClient.userPoolClientId });
    new CfnOutput(this, "AuthDomain", { value: this.domainBaseUrl });
  }
}
