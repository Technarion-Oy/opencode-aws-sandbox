# Demo: OpenCode with a self-hosted model

A one-off setup for recording a video. OpenCode runs in the usual sandbox, but its model runs on our own GPU server instead of Amazon Bedrock.

```text
VS Code ── tunnel ──> sandbox (Fargate): OpenCode
                          │  private network, port 11434
                          v
                      GPU server (EC2): Ollama + qwen3.8:27b
```

The server is plain Ubuntu, so part 2 is nearly the same on an on-premises server.

| | |
| :--- | :--- |
| Server | `g6e.xlarge`: NVIDIA L40S with 48 GB, 4 vCPUs, 32 GB of memory |
| Price | About $2 an hour in `eu-north-1` before VAT (December 2026), plus the sandbox |
| Automatic end | The server deletes itself 3 hours after launch, so it costs about $6 at most |

## Before the recording day

**Request GPU quota.** New accounts have none, and approval can take days. In the AWS console, open **Service Quotas > Amazon EC2 > Running On-Demand G and VT instances** in `eu-north-1` and request **4** or more vCPUs. Check the current value:

```bash
aws service-quotas get-service-quota --region eu-north-1 \
  --service-code ec2 --quota-code L-DB2E81BA --query Quota.Value
```

You also need the sandbox infrastructure deployed (see the [README](../README.md)) and the AWS CLI.

## 1. Create the server

Run everything in this part in **one terminal on your Mac**, because later commands use the variables.

Look up the sandbox's network:

```bash
export AWS_REGION=eu-north-1
output() {
  aws cloudformation describe-stacks --stack-name opencode-sandbox-sandbox \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
SANDBOX_SG="$(output SecurityGroupId)"
SUBNET="$(output PublicSubnetIds | cut -d, -f1)"
VPC="$(aws ec2 describe-subnets --subnet-ids "$SUBNET" --query 'Subnets[0].VpcId' --output text)"
echo "$SANDBOX_SG $SUBNET $VPC"
```

Create an SSH key and a firewall. Only your current IP address can use SSH, and only sandboxes can reach the model:

```bash
aws ec2 create-key-pair --key-name gpu-demo --key-type ed25519 \
  --query KeyMaterial --output text > ~/.ssh/gpu-demo.pem
chmod 600 ~/.ssh/gpu-demo.pem

GPU_SG="$(aws ec2 create-security-group --group-name gpu-demo \
  --description 'GPU demo server' --vpc-id "$VPC" --query GroupId --output text)"
aws ec2 authorize-security-group-ingress --group-id "$GPU_SG" \
  --protocol tcp --port 22 --cidr "$(curl -s https://checkip.amazonaws.com)/32"
aws ec2 authorize-security-group-ingress --group-id "$GPU_SG" \
  --protocol tcp --port 11434 --source-group "$SANDBOX_SG"
```

Prepare the automatic end. This script runs at first boot, and its timer survives reboots:

```bash
cat > /tmp/gpu-demo-init.sh <<'EOF'
#!/bin/bash
end="$(date -u -d '+3 hours' '+%Y-%m-%d %H:%M:%S UTC')"
cat > /etc/systemd/system/demo-end.service <<UNIT
[Service]
Type=oneshot
ExecStart=/usr/bin/systemctl poweroff
UNIT
cat > /etc/systemd/system/demo-end.timer <<UNIT
[Timer]
OnCalendar=$end
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now demo-end.timer
EOF
```

Launch the server. **Billing starts here.** Powering it off terminates it and deletes its disk:

```bash
INSTANCE="$(aws ec2 run-instances \
  --instance-type g6e.xlarge \
  --image-id resolve:ssm:/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id \
  --key-name gpu-demo --subnet-id "$SUBNET" --security-group-ids "$GPU_SG" \
  --associate-public-ip-address \
  --instance-initiated-shutdown-behavior terminate \
  --metadata-options HttpTokens=required \
  --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=100,VolumeType=gp3,DeleteOnTermination=true}' \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=gpu-demo}]' \
    'ResourceType=volume,Tags=[{Key=Name,Value=gpu-demo}]' \
  --user-data file:///tmp/gpu-demo-init.sh \
  --query 'Instances[0].InstanceId' --output text)"
aws ec2 wait instance-status-ok --instance-ids "$INSTANCE"
aws ec2 describe-instances --instance-ids "$INSTANCE" --output table \
  --query 'Reservations[0].Instances[0].{Public:PublicIpAddress,Private:PrivateIpAddress}'
```

Note both addresses: **public** for SSH, **private** for OpenCode.

## 2. Install the model server

Connect from your Mac:

```bash
ssh -i ~/.ssh/gpu-demo.pem ubuntu@<public-ip>
```

Check that the automatic end is scheduled, then install the GPU driver and reboot:

```bash
systemctl list-timers demo-end.timer
sudo apt-get update
sudo apt-get install -y ubuntu-drivers-common
sudo ubuntu-drivers install
sudo reboot
```

Reconnect after a minute. `nvidia-smi` should show an L40S:

```bash
nvidia-smi
```

Install Ollama and configure it:

```bash
curl -fsSL https://ollama.com/install.sh | sh
sudo mkdir -p /etc/systemd/system/ollama.service.d
sudo tee /etc/systemd/system/ollama.service.d/override.conf <<'EOF'
[Service]
Environment="OLLAMA_HOST=0.0.0.0:11434"
Environment="OLLAMA_CONTEXT_LENGTH=65536"
Environment="OLLAMA_KEEP_ALIVE=-1"
EOF
sudo systemctl daemon-reload
sudo systemctl restart ollama
```

These settings accept connections from other machines, give OpenCode the 64K context it needs, and keep the model in GPU memory between questions.

Download the model (18 GB) and test it:

```bash
ollama pull qwen3.8:27b
ollama run qwen3.8:27b --verbose "Write a haiku about servers."
ollama ps
```

`ollama ps` should show `100% GPU` and a context of `65536`. The `eval rate` is the generation speed in tokens per second.

> Ollama has no login. Here the firewall protects it. On-premises, allow only trusted machines, or put a reverse proxy with authentication and TLS in front of it.

## 3. Set up OpenCode in the sandbox

Start a sandbox from your Mac and connect to it in VS Code as usual:

```bash
./scripts/start-sandbox.sh --workflow base --name gpu-demo
```

In the sandbox's terminal, check that it reaches the server:

```bash
keepalive 3h
GPU_IP=<private-ip>
curl "http://$GPU_IP:11434/api/version"
```

Then point OpenCode at it. This changes only this sandbox:

```bash
config=~/.config/opencode/opencode.json
jq --arg url "http://$GPU_IP:11434/v1" '
  .model = "ollama/qwen3.8:27b"
  | .providers.ollama = {
      settings: { baseURL: $url },
      models: { "qwen3.8:27b": { limit: { context: 65536, output: 8192 } } }
    }
  | .policies = [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "ollama", effect: "allow" }
    ]' "$config" > /tmp/opencode.json && mv /tmp/opencode.json "$config"
opencode service stop
opencode models
```

- `limit` matches the server's context length. Otherwise OpenCode assumes the model's full 256K, and long sessions lose their beginning.
- `policies` blocks every other provider, so nothing in the video can come from Bedrock.

`opencode models` should list only `ollama/qwen3.8:27b`. If the list is empty, wait a few seconds and run it again. Now try it:

```bash
mkdir -p /workspace/demo && cd /workspace/demo && git init
opencode
```

## 4. Record

- Show `watch -n 1 nvidia-smi` over SSH beside OpenCode. GPU use rises when the model answers.
- Rehearse the exact prompt. A small, visible task works best, such as "Create a to-do app in a single HTML file".
- Ask one question just before recording, so that the model is loaded.
- Hide IP addresses, the AWS account ID and login codes.
- Finish before 22:00 UTC (midnight in Helsinki, 01:00 in summer), when every sandbox is stopped.
- Say "self-hosted" rather than "local": the model runs on a rented server, but the same software runs on your own hardware.

## 5. Delete everything

On your Mac. This works in a new terminal too:

```bash
export AWS_REGION=eu-north-1
./scripts/stop-sandbox.sh
INSTANCE="$(aws ec2 describe-instances --query 'Reservations[].Instances[].InstanceId' --output text \
  --filters Name=tag:Name,Values=gpu-demo Name=instance-state-name,Values=pending,running,stopping,stopped)"
echo "Deleting: $INSTANCE"
aws ec2 terminate-instances --instance-ids "$INSTANCE"
aws ec2 wait instance-terminated --instance-ids "$INSTANCE"
```

If `Deleting:` shows nothing, the server has already deleted itself, and the two commands after it fail harmlessly. Then delete the firewall and key, which cost nothing but are no longer needed:

```bash
aws ec2 delete-security-group --group-id "$(aws ec2 describe-security-groups \
  --filters Name=group-name,Values=gpu-demo --query 'SecurityGroups[0].GroupId' --output text)"
aws ec2 delete-key-pair --key-name gpu-demo
rm -f ~/.ssh/gpu-demo.pem /tmp/gpu-demo-init.sh
```

Check that no server or disk is left. Both lists should be empty:

```bash
aws ec2 describe-instances --query 'Reservations[].Instances[].InstanceId' \
  --filters Name=tag:Name,Values=gpu-demo Name=instance-state-name,Values=pending,running,stopping,stopped
aws ec2 describe-volumes --filters Name=tag:Name,Values=gpu-demo --query 'Volumes[].VolumeId'
```

## On your own server

Skip parts 1 and 5, and do part 2 on Ubuntu Server 24.04 with an NVIDIA GPU. 48 GB of GPU memory matches this demo. If Secure Boot is on, the driver installation may ask you to enroll a signing key.

In part 3, use the server's LAN address. The AWS sandbox cannot reach it without a VPN, so run OpenCode on a computer in the same network.

## Troubleshooting

- **`VcpuLimitExceeded`:** the GPU quota has not been approved yet.
- **`InsufficientInstanceCapacity`:** AWS has no free servers of this type in that zone. Set `SUBNET` to the second subnet (`cut -d, -f2`) and launch again.
- **SSH times out:** your IP address has changed. Repeat the port 22 rule.
- **`nvidia-smi` fails after the reboot:** see `ubuntu-drivers list` and `sudo dmesg | grep -i nvidia`.
- **The sandbox cannot reach port 11434:** use the private address, and check that `OLLAMA_HOST` is set with `systemctl cat ollama`.
- **OpenCode answers but never edits files, or prints raw tool calls:** check the context length with `ollama ps`.
- **Slow answers:** `ollama ps` must show `100% GPU`.
