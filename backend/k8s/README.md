# Deploying the voice assistant service

Plain manifests, same shape as the services in `nammayatri/infra` (`<env>/k8s/<namespace>/<app>`).

| File | What |
|---|---|
| `namespace.yaml` | `voice-assistant` namespace |
| `configmap.yaml` | settings (auth URL, rate limits, realtime limits, Grid URL) |
| `secret.example.yaml` | template for the keys; create the real Secret with `kubectl`, never commit values |
| `deployment.yaml` | 1 pod, `/health` probes, non-root, read-only filesystem |
| `service.yaml` | ClusterIP on port 80 → 8790 |
| `ingress.yaml` | public HTTPS + WebSocket host for the app |

## Before the first deploy
1. **Grid from the cluster.** Grid answers only from Juspay's network (403 from anywhere else).
   Check from a pod in the cluster:
   `kubectl run grid-check --rm -it --image=curlimages/curl --restart=Never -- curl -s -o /dev/null -w '%{http_code}\n' <GRID_BASE_URL>/models`
   (anything but 403 means the network can reach it; 401 = reachable, no key).
2. **Rider backend address.** Put master's in-cluster rider-app `/internal/auth` URL in
   `configmap.yaml` (`RIDER_AUTH_URL`): the same backend the APK logs into.
3. **Internal-auth key.** `RIDER_AUTH_API_KEY` must be a key rider-app accepts on `/internal/auth`:
   its `voiceAssistantServiceKey` once nammayatri `feat/voice-assistant-internal-auth-key` is deployed
   to master, else one of the existing internal-auth keys.
4. **Ingress.** Set the class, host and TLS secret in `ingress.yaml` to match how rider-app is exposed.

## Build and push the image
Jenkins: a Pipeline job on this repo with script path `backend/Jenkinsfile`. It builds the image and
pushes `asia-south1-docker.pkg.dev/ny-sandbox/beckn-uat/voice-assistant-service:<short commit>` (and
to `ny-prod` when ticked). Put that tag in `deployment.yaml`.

By hand:
```sh
cd backend
TAG=$(git rev-parse --short=7 HEAD)
docker build --platform linux/amd64 -t asia-south1-docker.pkg.dev/ny-sandbox/beckn-uat/voice-assistant-service:$TAG .
docker push asia-south1-docker.pkg.dev/ny-sandbox/beckn-uat/voice-assistant-service:$TAG
```

## Deploy
```sh
kubectl apply -f k8s/namespace.yaml
kubectl -n voice-assistant create secret generic voice-assistant-service \
  --from-literal=GRID_API_KEY=... --from-literal=RIDER_AUTH_API_KEY=...
kubectl apply -f k8s/configmap.yaml -f k8s/deployment.yaml -f k8s/service.yaml -f k8s/ingress.yaml
kubectl -n voice-assistant rollout status deploy/voice-assistant-service
```

## Check
```sh
curl https://voice-assistant.<master-domain>/health          # ok
kubectl -n voice-assistant logs deploy/voice-assistant-service -f
```
A realtime session logs one line when it ends: `realtime <model> 42s AppClosed rider=<id>`.

## Point the app at it
Build the APK with these in its env file:
```
ASSISTANT_URL=https://voice-assistant.<master-domain>
ASSISTANT_VOICE=realtime
ASSISTANT_REALTIME_MODEL=<one of REALTIME_MODELS>
```

## Scaling
Keep `replicas: 1` for now: the realtime limits (1 session per rider, `REALTIME_MAX_OPEN` per pod)
are in memory, and the Grid key allows 5 parallel sessions in total. Move those counters to Redis
and raise the Grid limit before adding pods.
