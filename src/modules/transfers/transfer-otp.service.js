import crypto from 'node:crypto';
import { query, withTx } from '../../database/pool.js';
import { audit } from '../../services/audit.js';
import { sendMail } from '../../services/mailer.js';
import { config } from '../../config/index.js';
import { AppError, unauthorized } from '../../utils/errors.js';
import { hashToken, newToken } from '../../middleware/auth.js';

const code = () => String(crypto.randomInt(100000, 1000000));
const fingerprint = (type, payload) => crypto.createHash('sha256').update(JSON.stringify({ type, payload })).digest('hex');

export async function requestTransferOtp(user, type, payload, ip) {
  const challengeId = newToken();
  const otp = code();
  await withTx(async client => {
    await client.query('UPDATE customer_transfer_otp_challenges SET used_at=now() WHERE user_id=$1 AND used_at IS NULL', [user.id]);
    await client.query(`INSERT INTO customer_transfer_otp_challenges
      (user_id,challenge_hash,otp_hash,transfer_type,payload_hash,expires_at)
      VALUES($1,$2,$3,$4,$5,now()+interval '10 minutes')`,
      [user.id, hashToken(challengeId), hashToken(otp), type, fingerprint(type, payload)]);
    await audit(client, { actorType:'customer', actorId:user.id, action:'transfer.otp_requested',
      entityType:'user', entityId:user.id, ip, details:{transfer_type:type} });
  });
  const delivery = await sendMail({ to:user.email, template:'transfer-otp', data:{code:otp, transferType:type} });
  if (!delivery.sent && config.isProd) {
    await query('UPDATE customer_transfer_otp_challenges SET used_at=now() WHERE challenge_hash=$1 AND used_at IS NULL',[hashToken(challengeId)]);
    throw new AppError(503,'transfer_otp_delivery_failed','We could not send the transfer verification code. Please try again.');
  }
  return { challengeId, expiresInSeconds:600, ...(config.exposeDevTokens ? {devOtp:otp} : {}) };
}

export async function consumeTransferOtp(userId, type, payload, challengeId, otp, ip) {
  const result = await withTx(async client => {
    const {rows} = await client.query(`SELECT * FROM customer_transfer_otp_challenges
      WHERE user_id=$1 AND challenge_hash=$2 AND used_at IS NULL AND expires_at>now()
      FOR UPDATE`,[userId,hashToken(challengeId)]);
    const challenge=rows[0];
    if(!challenge || challenge.attempts>=5) return {invalid:true};
    if(challenge.transfer_type!==type || challenge.payload_hash!==fingerprint(type,payload)) {
      await client.query('UPDATE customer_transfer_otp_challenges SET attempts=attempts+1 WHERE id=$1',[challenge.id]);
      return {invalid:true};
    }
    if(hashToken(String(otp))!==challenge.otp_hash) {
      await client.query('UPDATE customer_transfer_otp_challenges SET attempts=attempts+1 WHERE id=$1',[challenge.id]);
      return {invalid:true};
    }
    await client.query('UPDATE customer_transfer_otp_challenges SET used_at=now() WHERE id=$1',[challenge.id]);
    await audit(client,{actorType:'customer',actorId:userId,action:'transfer.otp_verified',entityType:'user',entityId:userId,ip,details:{transfer_type:type}});
    return {ok:true};
  });
  if(!result.ok) throw unauthorized('Transfer verification code is invalid, expired, or does not match these transfer details');
}
